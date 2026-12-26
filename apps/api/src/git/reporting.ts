import {
  AcornError,
  previewEnvironmentName,
  type DeploymentStatusReporter,
  type DeploymentStore,
  type DeploymentTrigger,
  type Domain,
  type ReportedDeploymentState,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { Repositories } from "@neotamia/ntacorn-database";
import { errorFields, type Logger } from "../logger";

// Bus subscriber of the GitHub Deployments API (NTA-19, spec M3 5): the deployment is created when an
// NTAcorn deployment from Git is queued, then follows it (in_progress, success with the primary URL,
// failure). Calls run in the background, one after the other per deployment, so a slow or failing
// GitHub never delays nor fails a deployment (subscriber isolation of M1).

/** Triggers that come from Git: only their deployments carry the commit GitHub deploys. */
export const GIT_TRIGGERS: readonly DeploymentTrigger[] = ["git_push", "git_tag", "pull_request"];

/** True for an error the provider may not raise again: an outage, a rate limit after retries. */
export function isTransientGitError(error: unknown): boolean {
  if (!(error instanceof AcornError)) return false;
  return (
    error.code === "GIT_PROVIDER_UNAVAILABLE" || (error.code === "INTERNAL_ERROR" && error.details?.retryable === true)
  );
}

/** The primary domain, else the platform one, else the first (I8). */
export function primaryDomain(domains: Domain[]): Domain | undefined {
  return domains.find(domain => domain.primary) ?? domains.find(domain => domain.origin === "platform") ?? domains[0];
}

/** HTTPS port of the edges when none is configured: the URLs then carry no port. */
export const DEFAULT_EDGE_HTTPS_PORT = 443;

/** `https://<host>`, with `:<port>` when the edge does not listen on 443 (NTA-101). */
export function httpsUrl(host: string, httpsPort: number = DEFAULT_EDGE_HTTPS_PORT): string {
  return httpsPort === DEFAULT_EDGE_HTTPS_PORT ? `https://${host}` : `https://${host}:${httpsPort}`;
}

/**
 * `https://<primary host>[:<port>]` of a resource, or undefined when it has no domain (not
 * exposed). `httpsPort` is the edge's public HTTPS port (ACORN_EDGE_HTTPS_PORT), default 443.
 */
export async function primaryUrl(
  repositories: Pick<Repositories, "domains">,
  resourceId: string,
  httpsPort?: number | undefined
): Promise<string | undefined> {
  const domain = primaryDomain(await repositories.domains.listByResource(resourceId));
  return domain ? httpsUrl(domain.host, httpsPort) : undefined;
}

export interface StatusReporting {
  /** Reports a state for the deployment once its earlier reports are done. Never throws. */
  report(deploymentId: string, state: ReportedDeploymentState, environmentUrl?: string): Promise<void>;
  /** Resolves once every report started so far is done (tests, shutdown, preview removal). */
  idle(): Promise<void>;
  stop(): void;
}

export interface StatusReportingOptions {
  bus: EventBus;
  store: DeploymentStore;
  repositories: Repositories;
  reporter: DeploymentStatusReporter;
  log: Logger;
  /** ACORN_EDGE_HTTPS_PORT: kept in the environment URL when it is not 443 (NTA-101). */
  edgeHttpsPort?: number | undefined;
}

export function createStatusReporting(options: StatusReportingOptions): StatusReporting {
  const { bus, store, repositories, reporter, log } = options;
  const chains = new Map<string, Promise<void>>();
  /** Deployments from Git seen queued by this process: skips a store read on their status changes. */
  const fromGit = new Set<string>();

  function enqueue(deploymentId: string, operation: string, work: () => Promise<void>): Promise<void> {
    const previous = chains.get(deploymentId) ?? Promise.resolve();
    const next = previous
      .then(work)
      .catch(error => {
        log("warn", "git.report_failed", { deploymentId, task: operation, ...errorFields(error) });
      })
      .finally(() => {
        if (chains.get(deploymentId) === next) chains.delete(deploymentId);
      });
    chains.set(deploymentId, next);
    return next;
  }

  /** Whether the deployment came from Git, from memory or, after a restart, from the store. */
  async function isFromGit(deploymentId: string): Promise<boolean> {
    if (fromGit.has(deploymentId)) return true;
    const record = await store.get(deploymentId);
    return record !== null && GIT_TRIGGERS.includes(record.trigger);
  }

  async function update(deploymentId: string, state: ReportedDeploymentState, environmentUrl?: string) {
    if (!(await isFromGit(deploymentId))) return;
    await reporter.updated({ deploymentId, state, ...(environmentUrl ? { environmentUrl } : {}) });
    if (state !== "in_progress") fromGit.delete(deploymentId);
  }
  const report = (deploymentId: string, state: ReportedDeploymentState, environmentUrl?: string) =>
    enqueue(deploymentId, state, () => update(deploymentId, state, environmentUrl));

  const unsubscribe = [
    bus.on("deployment.queued", payload => {
      if (!GIT_TRIGGERS.includes(payload.trigger)) return;
      fromGit.add(payload.deploymentId);
      void enqueue(payload.deploymentId, "started", async () => {
        const record = await store.get(payload.deploymentId);
        if (!record || record.sourceRef.kind !== "git") return;
        const environment = await repositories.environments.findById(payload.environmentId);
        if (!environment) return;
        const preview = environment.kind === "preview" ? environment.preview : undefined;
        await reporter.started({
          deployment: record,
          // A preview reports to `preview/pr-<n>`, a transient GitHub environment (spec M3 5).
          environmentName: preview ? previewEnvironmentName(preview.pullRequest) : environment.slug,
          transient: preview !== undefined,
        });
      });
    }),
    bus.on("deployment.status_changed", payload => {
      if (payload.to === "preparing") void report(payload.deploymentId, "in_progress");
      // Nothing ran (cancelled) or nothing runs any more (stopped).
      else if (payload.to === "cancelled" || payload.to === "stopped") void report(payload.deploymentId, "inactive");
    }),
    bus.on("deployment.succeeded", payload => {
      void enqueue(payload.deploymentId, "success", async () =>
        update(
          payload.deploymentId,
          "success",
          await primaryUrl(repositories, payload.resourceId, options.edgeHttpsPort)
        )
      );
    }),
    bus.on("deployment.failed", payload => {
      void report(payload.deploymentId, "failure");
    }),
  ];

  return {
    report,
    async idle() {
      while (chains.size > 0) await Promise.allSettled(chains.values());
    },
    stop() {
      for (const off of unsubscribe) off();
    },
  };
}
