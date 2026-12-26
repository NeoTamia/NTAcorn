import type { AcornEvents } from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Logger } from "../logger";

// The M3 bus events in the API log (NTA-94), one line each under the event's own name. Fields are
// picked one by one: ids, refs, commits and causes only, never a webhook payload nor a secret, so
// that a field added to an event later stays out of the log until it is listed here.

type PendingTriggerPayload = AcornEvents["trigger.pending"] | AcornEvents["trigger.dropped"];

const pendingFields = (payload: PendingTriggerPayload) => ({
  pendingTriggerId: payload.pendingTriggerId,
  resourceId: payload.resourceId,
  environmentId: payload.environmentId,
  pullRequest: payload.prNumber,
  ref: payload.ref,
  commitSha: payload.commitSha,
  reason: payload.reason,
});

/** Subscribes the log to the M3 bus events; returns the unsubscribe function. */
export function logGitEvents(bus: EventBus, log: Logger): () => void {
  const unsubscribers = [
    bus.on("git.event.received", payload =>
      log("info", "git.event.received", {
        provider: payload.provider,
        deliveryId: payload.deliveryId,
        gitEvent: payload.event,
        installationId: payload.installationId,
        repoId: payload.repoId,
      })
    ),
    bus.on("trigger.pending", payload =>
      log("info", "trigger.pending", { ...pendingFields(payload), waitingFor: payload.waitingFor })
    ),
    bus.on("trigger.fired", payload =>
      log("info", "trigger.fired", {
        pendingTriggerId: payload.pendingTriggerId,
        triggerId: payload.triggerId,
        resourceId: payload.resourceId,
        deploymentId: payload.deploymentId,
        ref: payload.ref,
        commitSha: payload.commitSha,
        reason: payload.reason,
      })
    ),
    bus.on("trigger.dropped", payload =>
      log("info", "trigger.dropped", { ...pendingFields(payload), cause: payload.cause })
    ),
    bus.on("preview.created", payload =>
      log("info", "preview.created", {
        projectId: payload.projectId,
        environmentId: payload.environmentId,
        slug: payload.slug,
        pullRequest: payload.pullRequest,
      })
    ),
    bus.on("preview.destroyed", payload =>
      log("info", "preview.destroyed", {
        projectId: payload.projectId,
        environmentId: payload.environmentId,
        slug: payload.slug,
        pullRequest: payload.pullRequest,
        cause: payload.cause,
      })
    ),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
