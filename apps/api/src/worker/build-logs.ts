import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";

// Retention of the control plane's build logs (NTA-103): the workspace writes every deployment's
// build output to ACORN_STATE_DIR/deployments/<id>/build.log (worker/workspace.ts), which is the
// local server's own build log (deviation 177) and the copy of a remote node's. The node logs keep
// the last ACORN_LOG_RETENTION_REVISIONS deployments of a resource; these directories follow the
// same count, pruned when a deployment of the resource starts preparing, as the node prunes when a
// deployment starts writing. A purged revision then answers 404 on its build stream too.

/** Every deployment of a resource, newest first: an instance upgraded with a long history is caught up at once. */
const HISTORY_LIMIT = 100_000;

export interface BuildLogRetentionOptions {
  bus: EventBus;
  repositories: Pick<Repositories, "deployments">;
  /** ACORN_STATE_DIR. */
  stateDir: string;
  /** Deployments kept per resource: the node logs' `retention.revisions`. */
  keep: number;
  log?: Logger | undefined;
}

export interface BuildLogRetention {
  /** Removes the build logs of the resource's deployments past the `keep` most recent. Returns their ids. */
  prune(resourceId: string): Promise<string[]>;
  /** Resolves once the prunes started so far are done (tests, shutdown). */
  idle(): Promise<void>;
  stop(): void;
}

export function createBuildLogRetention(options: BuildLogRetentionOptions): BuildLogRetention {
  const { bus, repositories, stateDir, keep } = options;
  const log = options.log ?? defaultLog;
  /** One prune per resource at a time: two deployments starting together would list the same rows. */
  const chains = new Map<string, Promise<unknown>>();

  async function prune(resourceId: string): Promise<string[]> {
    const deployments = await repositories.deployments.listByResource(resourceId, HISTORY_LIMIT);
    const removed = deployments.slice(Math.max(keep, 0)).map(deployment => deployment.id);
    // One directory after the other: a large backlog must not open thousands of handles at once.
    for (const deploymentId of removed)
      // oxlint-disable-next-line no-await-in-loop -- see above
      await rm(join(stateDir, "deployments", deploymentId), { recursive: true, force: true });
    return removed;
  }

  function schedule(resourceId: string): void {
    const previous = chains.get(resourceId) ?? Promise.resolve();
    const next = previous
      .then(() => prune(resourceId))
      .then(
        removed => {
          if (removed.length > 0) log("info", "logs.build_pruned", { resourceId, count: removed.length });
        },
        error => log("warn", "logs.build_prune_failed", { resourceId, ...errorFields(error) })
      )
      .finally(() => {
        if (chains.get(resourceId) === next) chains.delete(resourceId);
      });
    chains.set(resourceId, next);
  }

  const unsubscribe = bus.on("deployment.status_changed", payload => {
    if (payload.to === "preparing") schedule(payload.resourceId);
  });

  return {
    prune,
    async idle() {
      // oxlint-disable-next-line no-await-in-loop -- until no prune is left, those it started included
      while (chains.size > 0) await Promise.allSettled(chains.values());
    },
    stop: unsubscribe,
  };
}
