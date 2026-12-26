import {
  AcornError,
  PENDING_TRIGGER_TTL_MS,
  databaseImage,
  isExecutableDatabase,
  matchTriggerPattern,
  parseDuration,
  type CiState,
  type DeploymentSourceRef,
  type DeploymentTrigger,
  type GitCiEvent,
  type GitEventRepository,
  type GitInstallationEvent,
  type GitPullRequestEvent,
  type GitPushEvent,
  type GitRepository,
  type GitTagEvent,
  type NormalizedGitEvent,
  type PendingTrigger,
  type PendingTriggerReason,
  type PendingTriggerWait,
  type Preview,
  type Resource,
} from "@neotamia/ntacorn-contracts";
import { errorFields } from "../logger";
import { isTransientGitError, type StatusReporting } from "../git/reporting";
import type { DeploymentService } from "./deployments";
import { describePreview, pullRequestRef, templateEnvironment, type PreviewService } from "./previews";
import { ensureActive, type ControlPlaneDependencies, type Lookups } from "./types";

// Trigger engine and CI gate (NTA-21, NTA-15, spec M3 5, M3-H). A push or a tag is matched against
// the triggers of every resource linked to the repository (I30, M3-K); a pull request against the
// template resources of each project's preview policy. A matched trigger waits in pending_triggers
// for the CI of its exact head SHA (I35) or for an approval (a fork, I34), otherwise it is queued at
// once. The gate opens on CI events and on a poll every CI_POLL_INTERVAL_MS, and gives up after 24 h.

/** What a matched trigger deploys, before or without its pending row. */
interface Target {
  resourceId: string;
  triggerId?: string | undefined;
  environmentId?: string | undefined;
  prNumber?: number | undefined;
  commitSha: string;
  ref: string;
  reason: PendingTriggerReason;
}

const DEPLOYMENT_TRIGGERS: Record<PendingTriggerReason, DeploymentTrigger> = {
  push: "git_push",
  tag: "git_tag",
  pull_request: "pull_request",
};
/** Principal of the deployments the Git integration queues. */
const GIT_PRINCIPAL = "github";

const targetOf = (pending: PendingTrigger): Target => ({
  resourceId: pending.resourceId,
  triggerId: pending.triggerId,
  environmentId: pending.environmentId,
  prNumber: pending.prNumber,
  commitSha: pending.commitSha,
  ref: pending.ref,
  reason: pending.reason,
});

const pendingRef = (pending: PendingTrigger) => ({
  pendingTriggerId: pending.id,
  resourceId: pending.resourceId,
  commitSha: pending.commitSha,
  ref: pending.ref,
  reason: pending.reason,
  ...(pending.environmentId ? { environmentId: pending.environmentId } : {}),
  ...(pending.prNumber ? { prNumber: pending.prNumber } : {}),
});

/**
 * The full ref the trigger matched (`refs/tags/v1.0.0`) and its exact commit (I35, spec M3 5): the
 * fetch checks out this SHA, whatever the ref holds by then, and GitHub deploys it.
 */
function sourceRefOf(resource: Resource, target: Pick<Target, "ref" | "commitSha">): DeploymentSourceRef {
  if (!("source" in resource.spec) || resource.spec.source.kind !== "git")
    throw new AcornError("UNSUPPORTED", `Resource ${resource.id} does not build from Git`);
  return { kind: "git", url: resource.spec.source.repository.url, ref: target.ref, commitSha: target.commitSha };
}

export interface TriggerEngineOptions {
  deployments: DeploymentService;
  previews: PreviewService;
  reporting?: StatusReporting | undefined;
}

export function createTriggerEngine(
  dependencies: ControlPlaneDependencies,
  find: Lookups,
  options: TriggerEngineOptions
) {
  const { repositories, bus, log } = dependencies;
  const { deployments, previews } = options;
  const pendingTtlMs = dependencies.git?.pendingTtlMs ?? PENDING_TRIGGER_TTL_MS;

  async function drop(pending: PendingTrigger, cause: "ci_failed" | "expired" | "superseded" | "closed") {
    await bus?.emit("trigger.dropped", { ...pendingRef(pending), cause });
    if (cause !== "ci_failed" || !options.reporting) return;
    // M3-H: a GitHub deployment of that commit already exists (a redeploy, a re-run CI): it fails.
    const resourceIds = [pending.resourceId];
    if (pending.prNumber) {
      const template = await repositories.resources.findById(pending.resourceId);
      const preview = template && (await previewsOfTemplate(template, pending.prNumber));
      if (preview) resourceIds.push(preview.id);
    }
    for (const resourceId of resourceIds)
      for (const record of await repositories.deployments.listByResource(resourceId, 20))
        if (record.sourceRef.kind === "git" && record.sourceRef.commitSha === pending.commitSha)
          await options.reporting.report(record.id, "failure");
  }

  /** The copy of a template resource in the preview of a pull request. */
  async function previewsOfTemplate(template: Resource, pullRequest: number): Promise<Resource | undefined> {
    const environment = await find.environment(template.environmentId);
    const preview = await previews.previewOf(environment.projectId, pullRequest);
    if (!preview) return undefined;
    return (await repositories.resources.listByEnvironment(preview.id)).find(entry => entry.slug === template.slug);
  }

  async function hold(target: Target, waitingFor: PendingTriggerWait, expiresAt: Date): Promise<PendingTrigger> {
    const { pending, replaced } = await repositories.pendingTriggers.upsert({ ...target, waitingFor, expiresAt });
    // I35: what waited for an older head of the same ref is abandoned.
    if (replaced && replaced.commitSha !== pending.commitSha) await drop(replaced, "superseded");
    await bus?.emit("trigger.pending", { ...pendingRef(pending), waitingFor });
    if (waitingFor === "ci") await evaluate(pending);
    return pending;
  }

  /**
   * A pull request's deployment: its preview (created from the template on the first one), then
   * the copy of the template resource. Past the policy's limit the trigger waits for an approval.
   */
  async function firePullRequest(target: Target, pendingTriggerId: string | undefined): Promise<void> {
    const pullRequest = target.prNumber ?? 0;
    const template = await repositories.resources.findById(target.resourceId);
    const link = template && (await repositories.repositoryLinks.findByResource(template.id));
    if (!template || !link || template.status === "deleting") return;
    const { environment, project } = await find.lineage(template);
    const policy = await repositories.previewPolicies.get(project.id);
    if (!policy.enabled) return;
    let previewId: string;
    try {
      const preview = await previews.ensure({
        project,
        template: environment,
        policy,
        repoId: link.repoId,
        pullRequest,
        sha: target.commitSha,
      });
      previewId = preview.id;
    } catch (error) {
      if (!(error instanceof AcornError && error.code === "PREVIEW_LIMIT_REACHED")) throw error;
      log("warn", "preview.limit_reached", { projectId: project.id, count: policy.maxConcurrent });
      await hold(target, "approval", new Date(Date.now() + parseDuration(policy.ttl)));
      return;
    }
    const copies = await repositories.resources.listByEnvironment(previewId);
    const copy = copies.find(entry => entry.slug === template.slug);
    if (!copy) return;
    // M5-K (lot AD): the preview's databases are queued first, so that the seed step of the
    // applications finds them running.
    for (const database of copies)
      if (
        isExecutableDatabase(database.spec) &&
        (await repositories.deployments.listByResource(database.id, 1)).length === 0
      )
        await deployments.queue(database.id, {
          trigger: "pull_request",
          triggeredBy: GIT_PRINCIPAL,
          sourceRef: { kind: "image", image: databaseImage(database.spec) },
        });
    const deployment = await deployments.queue(copy.id, {
      trigger: "pull_request",
      triggeredBy: GIT_PRINCIPAL,
      sourceRef: sourceRefOf(copy, target),
    });
    await bus?.emit("trigger.fired", {
      resourceId: copy.id,
      ...(pendingTriggerId ? { pendingTriggerId } : {}),
      deploymentId: deployment.id,
      commitSha: target.commitSha,
      ref: target.ref,
      reason: target.reason,
    });
  }

  async function fire(target: Target, pendingTriggerId?: string): Promise<void> {
    if (target.reason === "pull_request") return firePullRequest(target, pendingTriggerId);
    const resource = await repositories.resources.findById(target.resourceId);
    if (!resource || resource.status === "deleting") return;
    const deployment = await deployments.queue(resource.id, {
      trigger: DEPLOYMENT_TRIGGERS[target.reason],
      triggeredBy: GIT_PRINCIPAL,
      sourceRef: sourceRefOf(resource, target),
    });
    await bus?.emit("trigger.fired", {
      resourceId: resource.id,
      ...(pendingTriggerId ? { pendingTriggerId } : {}),
      ...(target.triggerId ? { triggerId: target.triggerId } : {}),
      deploymentId: deployment.id,
      commitSha: target.commitSha,
      ref: target.ref,
      reason: target.reason,
    });
  }

  /**
   * The CI gate of one pending trigger (M3-H): the combined state of its exact SHA (I35). Pending
   * keeps it; success fires it, failure drops it. Only the caller that takes the row acts on it, so
   * a CI event and the poll never both fire it. A provider outage leaves it waiting.
   */
  async function evaluate(pending: PendingTrigger): Promise<void> {
    if (pending.waitingFor !== "ci") return;
    const link = await repositories.repositoryLinks.findByResource(pending.resourceId);
    if (!link) {
      const taken = await repositories.pendingTriggers.take(pending.id);
      if (taken) await drop(taken, "closed");
      return;
    }
    const provider = dependencies.git?.provider;
    if (!provider) return;
    let state: CiState;
    try {
      state = await provider.combinedCiState(link, pending.commitSha);
    } catch (error) {
      // Transient (outage, rate limit) or lost access: the poll tries again until the trigger expires.
      log(isTransientGitError(error) ? "info" : "warn", "trigger.ci_unknown", {
        resourceId: pending.resourceId,
        ...errorFields(error),
      });
      return;
    }
    if (state === "pending") return;
    const taken = await repositories.pendingTriggers.take(pending.id);
    if (!taken) return;
    if (state === "success") await fire(targetOf(taken), taken.id);
    else await drop(taken, "ci_failed");
  }

  async function followRename(repository: GitEventRepository): Promise<void> {
    await repositories.repositoryLinks.renameRepository(repository.repoId, {
      owner: repository.owner,
      repo: repository.repo,
    });
  }

  async function onRef(event: GitPushEvent | GitTagEvent): Promise<void> {
    if (event.deleted) return;
    await followRename(event.repository);
    const kind = event.type === "push" ? "branch" : "tag";
    const name = event.type === "push" ? event.branch : event.tag;
    const seen = new Set<string>();
    for (const { trigger } of await repositories.deployTriggers.listForRepository(event.repository.repoId, kind)) {
      // One deployment per resource, even when several of its triggers match (M3-K).
      if (seen.has(trigger.resourceId) || !matchTriggerPattern(trigger.pattern, name)) continue;
      seen.add(trigger.resourceId);
      const target: Target = {
        resourceId: trigger.resourceId,
        triggerId: trigger.id,
        environmentId: trigger.environmentId,
        commitSha: event.headSha,
        ref: event.ref,
        reason: event.type === "push" ? "push" : "tag",
      };
      await isolated(trigger.resourceId, () =>
        trigger.requireCiPass
          ? hold(target, "ci", new Date(Date.now() + pendingTtlMs)).then(() => undefined)
          : fire(target)
      );
    }
  }

  async function onPullRequest(event: GitPullRequestEvent): Promise<void> {
    await followRename(event.repository);
    // The projects whose resources build from the repository, outside previews.
    const projects = new Map<string, string[]>();
    for (const link of await repositories.repositoryLinks.listByRepoId(event.repository.repoId)) {
      const resource = await repositories.resources.findById(link.resourceId);
      if (!resource) continue;
      const environment = await repositories.environments.findById(resource.environmentId);
      if (!environment || environment.kind !== "permanent") continue;
      projects.set(environment.projectId, [...(projects.get(environment.projectId) ?? []), resource.id]);
    }
    for (const [projectId, resourceIds] of projects)
      await isolated(projectId, async () => {
        if (event.action === "closed") {
          await previews.destroy(projectId, event.number, "closed");
          return;
        }
        const policy = await repositories.previewPolicies.get(projectId);
        if (!policy.enabled) return;
        const template = await templateEnvironment(repositories, projectId, policy);
        if (!template) return;
        for (const resourceId of resourceIds) {
          const resource = await repositories.resources.findById(resourceId);
          if (resource?.environmentId !== template.id) continue;
          const target: Target = {
            resourceId,
            prNumber: event.number,
            commitSha: event.headSha,
            ref: pullRequestRef(event.number),
            reason: "pull_request",
          };
          // I34: a fork never deploys on its own, each of its heads waits for an administrator.
          if (event.fork) await hold(target, "approval", new Date(Date.now() + parseDuration(policy.ttl)));
          else if (policy.requireCiPass) await hold(target, "ci", new Date(Date.now() + pendingTtlMs));
          else await fire(target);
        }
      });
  }

  async function onCi(event: GitCiEvent): Promise<void> {
    for (const pending of await repositories.pendingTriggers.listByCommit(event.sha))
      if (pending.waitingFor === "ci") await isolated(pending.resourceId, () => evaluate(pending));
  }

  async function onInstallation(event: GitInstallationEvent): Promise<void> {
    const setup = dependencies.git?.setup;
    const id = event.installationId;
    switch (event.action) {
      case "deleted":
        setup?.forgetInstallation(id);
        await repositories.gitInstallations.remove(id);
        return;
      case "suspend":
        setup?.forgetInstallation(id);
        await repositories.gitInstallations.setSuspended(id, new Date());
        return;
      case "unsuspend":
        await repositories.gitInstallations.setSuspended(id, null);
        return;
      case "repositories_removed":
        await repositories.gitInstallations.updateRepositories(id, {
          removed: (event.repositoriesRemoved ?? []).map(entry => entry.repoId),
        });
        return;
      default: {
        const app = await repositories.gitApps.get(event.provider);
        if (!app) return;
        // The payload lists repositories without their default branch: the installation's list has it.
        let listed: GitRepository[] | undefined;
        try {
          listed = await setup?.installationRepositories(id);
        } catch (error) {
          log("warn", "git.installation_sync_failed", errorFields(error));
        }
        if (!listed && event.action === "repositories_added") {
          const updated = await repositories.gitInstallations.updateRepositories(id, {
            added: event.repositoriesAdded ?? [],
          });
          if (updated) return;
        }
        const cached = listed ?? event.repositoriesAdded;
        await repositories.gitInstallations.upsert({
          gitAppId: app.id,
          installationId: id,
          accountLogin: event.account.login,
          accountType: event.account.type,
          ...(cached ? { repositories: cached } : {}),
        });
      }
    }
  }

  /** One target's failure is logged and never stops the others of the same event. */
  async function isolated(subject: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      log("warn", "trigger.failed", { resourceId: subject, ...errorFields(error) });
    }
  }

  return {
    /** One normalized webhook event, from the Git worker. */
    async handle(event: NormalizedGitEvent): Promise<void> {
      switch (event.type) {
        case "push":
        case "tag":
          return onRef(event);
        case "pull_request":
          return onPullRequest(event);
        case "ci":
          return onCi(event);
        case "installation":
          return onInstallation(event);
      }
    },

    /** The 60 s poll of the CI gate: expired triggers go, the others ask for their CI state again. */
    async pollCi(poll: { now?: Date | undefined; limit?: number | undefined } = {}): Promise<void> {
      for (const expired of await repositories.pendingTriggers.takeExpired(poll.now)) await drop(expired, "expired");
      for (const pending of await repositories.pendingTriggers.listWaiting("ci", { limit: poll.limit ?? 100 }))
        await isolated(pending.resourceId, () => evaluate(pending));
    },

    /**
     * `acorn preview approve` (I34): the pull request's triggers waiting for an approval move to the
     * CI gate, or deploy at once without it. PREVIEW_LIMIT_REACHED while the project is at its limit.
     * The approval names the head commit that was reviewed (NTA-114): when the pull request moved
     * on since, CONFIG_CONFLICT names the new head, which waits for an approval of its own.
     */
    async approve(projectId: string, pullRequest: number, headSha: string): Promise<Preview> {
      ensureActive(await find.project(projectId), "project");
      const waiting = (await repositories.pendingTriggers.listPullRequests(projectId)).filter(
        entry => entry.prNumber === pullRequest && entry.waitingFor === "approval"
      );
      const moved = waiting.find(entry => entry.commitSha !== headSha.toLowerCase());
      if (moved)
        throw new AcornError(
          "CONFIG_CONFLICT",
          `Pull request #${pullRequest} now points at ${moved.commitSha.slice(0, 12)}, not at the approved ` +
            `commit: review ${moved.commitSha}, then approve it`,
          { headSha: moved.commitSha }
        );
      const current = async () => (await previews.list(projectId)).find(entry => entry.pullRequest === pullRequest);
      if (waiting.length === 0) {
        const preview = await current();
        if (preview) return preview;
        throw new AcornError("NOT_FOUND", `Pull request #${pullRequest} has no preview waiting for an approval`);
      }
      const policy = await repositories.previewPolicies.get(projectId);
      if (!(await previews.previewOf(projectId, pullRequest))) {
        const count = (await repositories.environments.listPreviews(projectId)).length;
        if (count >= policy.maxConcurrent)
          throw new AcornError("PREVIEW_LIMIT_REACHED", `The project already has ${count} preview environments`);
      }
      for (const pending of waiting) {
        const target = targetOf(pending);
        if (policy.requireCiPass) await hold(target, "ci", new Date(Date.now() + pendingTtlMs));
        else {
          const taken = await repositories.pendingTriggers.take(pending.id);
          if (taken) await fire(target, taken.id);
        }
      }
      return (await current()) ?? describePreview(projectId, pullRequest, undefined, waiting);
    },
  };
}

export type TriggerEngine = ReturnType<typeof createTriggerEngine>;
