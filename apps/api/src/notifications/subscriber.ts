import {
  DEFAULT_ORGANIZATION_ID,
  type AcornEvents,
  type DeploymentStatus,
  type Environment,
  type NotificationEvent,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import {
  matchesFilter,
  renderNotification,
  type NotificationDispatcher,
  type NotificationSubject,
} from "@neotamia/ntacorn-notify";
import { primaryUrl } from "../git/reporting";
import { errorFields, type Logger } from "../logger";

// Bus subscriber of the notifications (NTA-71, M5-H). Each event of NOTIFICATION_EVENTS becomes a
// NotificationSubject (names of its project, environment and resource...), goes through the enabled
// rules of its organization and project that follow it and their filters, and reaches the queue once
// per channel through the burst guard. Work runs in the background and never throws, so a slow
// database or a failing channel never delays nor fails what emitted the event (subscriber isolation
// of M1).
//
// | Notification event     | Bus event                                                      |
// | ---------------------- | -------------------------------------------------------------- |
// | `deployment.started`   | `deployment.status_changed` to `starting`                      |
// | `deployment.succeeded` | `deployment.succeeded`                                         |
// | `deployment.failed`    | `deployment.failed`                                            |
// | `preview.ready`        | `preview.ready`, emitted here at a preview's first activation  |
// | `backup.failed`        | `backup.failed` (lot AD)                                       |
// | `agent.disconnected`   | `server.status_changed` to `offline`                           |
// | `certificate.expiring` | `certificate.expiring` (lot AE's daily job)                    |

export interface NotificationSubscriberOptions {
  bus: EventBus;
  repositories: Repositories;
  dispatcher: NotificationDispatcher;
  log: Logger;
  now?: (() => Date) | undefined;
  /** ACORN_EDGE_HTTPS_PORT: kept in the URLs of the messages when it is not 443 (NTA-101). */
  edgeHttpsPort?: number | undefined;
}

export interface NotificationSubscriber {
  /** Resolves once every event seen so far is dispatched (tests, shutdown). */
  idle(): Promise<void>;
  stop(): void;
}

/** What the deployment events report as the deployment's status, for the rules' `statuses`. */
const DEPLOYMENT_STATUS: Record<"deployment.started" | "deployment.succeeded" | "deployment.failed", DeploymentStatus> =
  {
    "deployment.started": "starting",
    "deployment.succeeded": "active",
    "deployment.failed": "failed",
  };

export function createNotificationSubscriber(options: NotificationSubscriberOptions): NotificationSubscriber {
  const { bus, repositories, dispatcher, log } = options;
  const now = options.now ?? (() => new Date());
  const pending = new Set<Promise<void>>();

  function background(event: NotificationEvent, work: () => Promise<void>): void {
    const promise = work()
      .catch(error => log("error", "notification.dispatch_failed", { notificationEvent: event, ...errorFields(error) }))
      .finally(() => pending.delete(promise));
    pending.add(promise);
  }

  /** The names of a resource's parents, as far as they still exist. */
  async function lineage(ref: { projectId: string; environmentId: string; resourceId?: string | undefined }) {
    const [project, environment, resource] = await Promise.all([
      repositories.projects.findById(ref.projectId),
      repositories.environments.findById(ref.environmentId),
      ref.resourceId ? repositories.resources.findById(ref.resourceId) : Promise.resolve(null),
    ]);
    return {
      // M4-A: every project belongs to an organization, `default` until multi-organization UIs.
      orgId: project ? (project.orgId ?? DEFAULT_ORGANIZATION_ID) : undefined,
      project: project ? { id: project.id, slug: project.slug } : undefined,
      environment: environment ? { id: environment.id, slug: environment.slug, kind: environment.kind } : undefined,
      resource: resource ? { id: resource.id, slug: resource.slug } : undefined,
      preview: environment?.preview ? { pullRequest: environment.preview.pullRequest } : undefined,
      raw: environment,
    };
  }

  /** The enabled rules of the scope that follow the event and whose filter takes it, then the queue. */
  async function notify(subject: NotificationSubject, scope: { orgId: string; projectId?: string | undefined }) {
    const rules = await repositories.notificationRules.following(subject.event, scope);
    const channels = rules.filter(rule => matchesFilter(rule.filter, subject)).map(rule => rule.channelId);
    if (channels.length === 0) return;
    const result = await dispatcher.dispatch(channels, renderNotification(subject));
    log("info", "notification.dispatched", {
      notificationEvent: subject.event,
      queued: result.queued.length,
      suppressed: result.suppressed.length,
    });
  }

  /** Organizations a server event concerns: servers belong to the instance, so all of them. */
  async function organizations(): Promise<string[]> {
    return (await repositories.organizations.list()).map(organization => organization.id);
  }

  async function deploymentEvent(
    event: keyof typeof DEPLOYMENT_STATUS,
    payload: AcornEvents["deployment.succeeded"] & { errorCode?: AcornEvents["deployment.failed"]["errorCode"] }
  ) {
    const found = await lineage(payload);
    if (!found.orgId) return;
    const subject: NotificationSubject = {
      event,
      at: now(),
      project: found.project,
      environment: found.environment,
      resource: found.resource,
      deployment: {
        id: payload.deploymentId,
        revision: payload.revision,
        status: DEPLOYMENT_STATUS[event],
        ...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
      },
      ...(event === "deployment.succeeded"
        ? { url: await primaryUrl(repositories, payload.resourceId, options.edgeHttpsPort) }
        : {}),
    };
    await notify(subject, { orgId: found.orgId, projectId: payload.projectId });
    if (event === "deployment.succeeded" && found.raw?.kind === "preview")
      await previewActivated(found.raw, payload.deploymentId);
  }

  /** NTA-93: the first activation of a preview's deployments makes it ready (PreviewState `active`). */
  async function previewActivated(environment: Environment, deploymentId: string) {
    if (!environment.preview) return;
    for (const resource of await repositories.resources.listByEnvironment(environment.id)) {
      const deployments = await repositories.deployments.listByResource(resource.id, 50);
      if (deployments.some(deployment => deployment.id !== deploymentId && deployment.activatedAt)) return;
    }
    await bus.emit("preview.ready", {
      projectId: environment.projectId,
      environmentId: environment.id,
      slug: environment.slug,
      pullRequest: environment.preview.pullRequest,
    });
  }

  /** The URL of a preview: the primary host of its first exposed resource. */
  async function previewUrl(environmentId: string): Promise<string | undefined> {
    for (const resource of await repositories.resources.listByEnvironment(environmentId)) {
      const url = await primaryUrl(repositories, resource.id, options.edgeHttpsPort);
      if (url) return url;
    }
    return undefined;
  }

  const unsubscribe = [
    bus.on("deployment.status_changed", payload => {
      if (payload.to !== "starting") return;
      background("deployment.started", () => deploymentEvent("deployment.started", payload));
    }),
    bus.on("deployment.succeeded", payload => {
      background("deployment.succeeded", () => deploymentEvent("deployment.succeeded", payload));
    }),
    bus.on("deployment.failed", payload => {
      background("deployment.failed", () => deploymentEvent("deployment.failed", payload));
    }),
    bus.on("preview.ready", payload => {
      background("preview.ready", async () => {
        const found = await lineage(payload);
        if (!found.orgId) return;
        await notify(
          {
            event: "preview.ready",
            at: now(),
            project: found.project,
            environment: found.environment,
            preview: { pullRequest: payload.pullRequest },
            url: await previewUrl(payload.environmentId),
          },
          { orgId: found.orgId, projectId: payload.projectId }
        );
      });
    }),
    bus.on("backup.failed", payload => {
      background("backup.failed", async () => {
        const found = await lineage(payload);
        if (!found.orgId) return;
        await notify(
          {
            event: "backup.failed",
            at: now(),
            project: found.project,
            environment: found.environment,
            resource: found.resource,
            backup: { policyId: payload.policyId, runId: payload.runId, errorCode: payload.errorCode },
          },
          { orgId: found.orgId, projectId: payload.projectId }
        );
      });
    }),
    bus.on("server.status_changed", payload => {
      if (payload.to !== "offline" || payload.from === "offline") return;
      background("agent.disconnected", async () => {
        const subject: NotificationSubject = {
          event: "agent.disconnected",
          at: now(),
          server: { id: payload.serverId, slug: payload.slug },
        };
        for (const orgId of await organizations()) await notify(subject, { orgId });
      });
    }),
    bus.on("certificate.expiring", payload => {
      background("certificate.expiring", async () => {
        const found = await lineage(payload);
        if (!found.orgId) return;
        await notify(
          {
            event: "certificate.expiring",
            at: now(),
            project: found.project,
            environment: found.environment,
            resource: found.resource,
            certificate: { host: payload.host, notAfter: payload.notAfter, daysLeft: payload.daysLeft },
            url: `https://${payload.host}`,
          },
          { orgId: found.orgId, projectId: payload.projectId }
        );
      });
    }),
  ];

  return {
    async idle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    stop() {
      for (const off of unsubscribe) off();
    },
  };
}
