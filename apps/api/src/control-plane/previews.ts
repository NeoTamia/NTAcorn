import {
  AcornError,
  LOCAL_SERVER_ID,
  isExposable,
  parseDuration,
  previewEnvironmentSlug,
  type BasicAuth,
  type Environment,
  type PendingTrigger,
  type Preview,
  type PreviewPolicy,
  type PreviewState,
  type Project,
  type Resource,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";
import { primaryUrl, type StatusReporting } from "../git/reporting";
import type { DeletionService } from "./deletion";
import { platformHostOf } from "./hosts";
import { ensureActive, type ControlPlaneDependencies, type Lookups } from "./types";

// Preview environments of pull requests (NTA-15, spec M3-F, I32, I33). A preview is an environment
// `pr-<n>` of kind preview, created from the template environment of the project's policy when its
// first resource passes its gate: the resources linked to the repository, their platform domains and
// their variables are copied, the `preview` profile kept apart and applied over `default`. It runs
// on the template's server and goes with the orchestrated deletion, volumes included.

/** Full ref of a pull request's head: the key of its pending triggers (I35). */
export const pullRequestRef = (pullRequest: number): string => `refs/pull/${pullRequest}/head`;

/** The policy's template, else `staging`, else `production` (M3-F); permanent environments only. */
export async function templateEnvironment(
  repositories: Pick<Repositories, "environments" | "previewPolicies">,
  projectId: string,
  policy?: PreviewPolicy
): Promise<Environment | null> {
  const { templateEnvironmentId } = policy ?? (await repositories.previewPolicies.get(projectId));
  const usable = (environment: Environment | null) =>
    environment?.projectId === projectId && environment.kind === "permanent" ? environment : null;
  if (templateEnvironmentId) {
    const chosen = usable(await repositories.environments.findById(templateEnvironmentId));
    if (chosen) return chosen;
  }
  return (
    usable(await repositories.environments.findBySlug(projectId, "staging")) ??
    usable(await repositories.environments.findBySlug(projectId, "production"))
  );
}

/** The spec of a copy: no repository link yet, bindings remapped, the policy's basic auth (NTA-15). */
function previewSpec(
  spec: ResourceSpec,
  options: { bindings: Map<string, string>; basicAuth?: BasicAuth | undefined; linkId?: string | undefined }
): ResourceSpec {
  const copy = structuredClone(spec);
  if ("source" in copy && copy.source.kind === "git") {
    const { repositoryLinkId: _template, ...repository } = copy.source.repository;
    copy.source.repository = options.linkId ? { ...repository, repositoryLinkId: options.linkId } : repository;
  }
  // A binding to a resource of the template that was not copied would cross environments.
  if ("bindings" in copy && copy.bindings)
    copy.bindings = copy.bindings.flatMap(binding => {
      const target = options.bindings.get(binding.resourceId);
      return target ? [{ ...binding, resourceId: target }] : [];
    });
  if (options.basicAuth && isExposable(copy) && copy.exposure)
    copy.exposure = { ...copy.exposure, http: { ...copy.exposure.http, basicAuth: options.basicAuth } };
  return copy;
}

/** What the deployments of a preview tell: whether one was activated, and the URL it serves. */
export interface PreviewLiveness {
  activated: boolean;
  url?: string | undefined;
}

/** The state a pull request's preview is in, from its environment and its pending triggers. */
function previewState(
  environment: Environment | undefined,
  pending: PendingTrigger[],
  activated: boolean
): PreviewState {
  if (environment?.status === "deleting") return "deleting";
  if (pending.some(entry => entry.waitingFor === "approval")) return "awaiting_approval";
  if (pending.some(entry => entry.waitingFor === "ci")) return "waiting_ci";
  // NTA-93: between its creation and the activation of its first deployment.
  return activated ? "active" : "deploying";
}

/**
 * The preview a pull request has, built from its environment, its pending triggers and its
 * deployments. Its URL is given once it serves, from the activation of its first deployment.
 */
export function describePreview(
  projectId: string,
  pullRequest: number,
  environment: Environment | undefined,
  pending: PendingTrigger[],
  live: PreviewLiveness = { activated: false }
): Preview {
  const awaiting = pending.find(entry => entry.waitingFor === "approval");
  const latest = pending.at(-1);
  const activated = environment !== undefined && live.activated;
  const state = previewState(environment, pending, activated);
  const url = activated ? live.url : undefined;
  const createdAt = environment?.createdAt ?? pending[0]?.createdAt;
  const expiresAt = environment?.expiresAt ?? awaiting?.expiresAt;
  return {
    projectId,
    pullRequest,
    state,
    slug: previewEnvironmentSlug(pullRequest),
    ...(environment ? { environmentId: environment.id } : {}),
    headRef: environment?.preview?.ref ?? latest?.ref ?? pullRequestRef(pullRequest),
    headSha: latest?.commitSha ?? environment?.preview?.sha ?? "",
    // Only a fork's pull request waits for an approval (I34); PreviewInfo does not record the fork.
    fork: awaiting !== undefined,
    ...(url ? { url } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

export type PreviewDestroyCause = "closed" | "expired" | "manual";

export interface PreviewServiceOptions {
  deletion: DeletionService;
  reporting?: StatusReporting | undefined;
}

export function createPreviewService(
  dependencies: ControlPlaneDependencies,
  find: Lookups,
  options: PreviewServiceOptions
) {
  const { repositories, bus } = dependencies;

  const previewOf = async (projectId: string, pullRequest: number) => {
    const environment = await repositories.environments.findBySlug(projectId, previewEnvironmentSlug(pullRequest));
    return environment?.kind === "preview" ? environment : null;
  };

  /** bcrypt of the policy's password, for the edge (Caddy keeps no clear password). */
  async function basicAuthOf(projectId: string): Promise<BasicAuth | undefined> {
    const stored = await repositories.previewPolicies.basicAuth(projectId);
    if (!stored) return undefined;
    return { user: stored.user, passwordHash: await Bun.password.hash(stored.password, { algorithm: "bcrypt" }) };
  }

  /** Copies the template resources linked to the repository into a new preview environment. */
  async function copyTemplate(project: Project, template: Environment, environment: Environment, repoId: number) {
    const links = (await repositories.repositoryLinks.listByRepoId(repoId)).filter(link => link.resourceId);
    const sources: { resource: Resource; link?: (typeof links)[number] | undefined }[] = [];
    for (const link of links) {
      const resource = await repositories.resources.findById(link.resourceId);
      if (resource?.environmentId === template.id && resource.status !== "deleting") sources.push({ resource, link });
    }
    // M5-K (lot AD): the databases the copies bind to, and the one of the preview seed, have no
    // repository link; they are copied too, so a preview runs (and seeds) its own database, removed
    // with it (I33).
    const seed = await repositories.seedPolicies.get(project.id);
    const bound = new Set(
      sources.flatMap(({ resource }) =>
        "bindings" in resource.spec ? (resource.spec.bindings ?? []).map(binding => binding.resourceId) : []
      )
    );
    for (const resource of await repositories.resources.listByEnvironment(template.id))
      if (
        resource.spec.type === "database" &&
        resource.status !== "deleting" &&
        !sources.some(source => source.resource.id === resource.id) &&
        (bound.has(resource.id) || (seed?.enabled === true && seed.resourceSlug === resource.slug))
      )
        sources.push({ resource });
    const basicAuth = await basicAuthOf(project.id);
    // First the resources, then their links and bindings, which name the copies.
    const copies = new Map<string, Resource>();
    for (const { resource } of sources) {
      const spec = previewSpec(resource.spec, { bindings: new Map(), basicAuth });
      const created = await repositories.resources.create(
        environment.id,
        { slug: resource.slug, name: resource.name, spec },
        { platformHost: await platformHostOf(repositories, find, environment.id, resource.slug) }
      );
      copies.set(resource.id, created);
    }
    const bindings = new Map([...copies].map(([templateId, copy]) => [templateId, copy.id]));
    for (const { resource, link } of sources) {
      const copy = copies.get(resource.id);
      if (!copy) continue;
      const copiedLink = link
        ? await repositories.repositoryLinks.put(copy.id, {
            installationId: link.installationId,
            owner: link.owner,
            repo: link.repo,
            repoId: link.repoId,
            defaultBranch: link.defaultBranch,
            path: link.path,
          })
        : undefined;
      const spec = previewSpec(resource.spec, { bindings, basicAuth, linkId: copiedLink?.id });
      await repositories.resources.update(copy.id, { spec }, copy.specVersion, {
        platformHost: await platformHostOf(repositories, find, environment.id, copy.slug),
      });
      await repositories.variables.copy(
        { environmentId: template.id, resourceId: resource.id },
        { environmentId: environment.id, resourceId: copy.id }
      );
      await bus?.emit("resource.created", {
        projectId: project.id,
        environmentId: environment.id,
        resourceId: copy.id,
        slug: copy.slug,
        type: copy.type,
      });
    }
  }

  /**
   * The preview of the pull request, created from the template on its first deployment (I32: one
   * per pull request and project). A new head refreshes its expiry, the inactivity TTL of M3-F.
   * PREVIEW_LIMIT_REACHED past the policy's `maxConcurrent`.
   */
  async function ensure(input: {
    project: Project;
    template: Environment;
    policy: PreviewPolicy;
    repoId: number;
    pullRequest: number;
    sha: string;
  }): Promise<Environment> {
    const { project, template, policy, pullRequest } = input;
    const preview = { pullRequest, ref: pullRequestRef(pullRequest), sha: input.sha };
    const expiresAt = new Date(Date.now() + parseDuration(policy.ttl));
    const existing = await previewOf(project.id, pullRequest);
    if (existing) {
      ensureActive(existing, "preview environment");
      return (await repositories.environments.touchPreview(existing.id, { preview, expiresAt })) ?? existing;
    }
    let environment: Environment;
    try {
      environment = await repositories.environments.createPreview(project.id, {
        slug: previewEnvironmentSlug(pullRequest),
        name: `Pull request #${pullRequest}`,
        // M3-F, M2: the preview runs where its template runs.
        serverId: template.serverId ?? LOCAL_SERVER_ID,
        defaults: template.defaults,
        preview,
        expiresAt,
        maxConcurrent: policy.maxConcurrent,
      });
    } catch (error) {
      // Another trigger of the same pull request created it meanwhile.
      const raced =
        error instanceof AcornError && error.code === "SLUG_TAKEN" && (await previewOf(project.id, pullRequest));
      if (raced) return raced;
      throw error;
    }
    for (const profile of ["default", "preview"] as const)
      await repositories.variables.copy(
        { environmentId: template.id, profile },
        { environmentId: environment.id, profile }
      );
    await copyTemplate(project, template, environment, input.repoId);
    await bus?.emit("environment.created", {
      projectId: project.id,
      environmentId: environment.id,
      slug: environment.slug,
    });
    await bus?.emit("preview.created", {
      projectId: project.id,
      environmentId: environment.id,
      slug: environment.slug,
      pullRequest,
    });
    return environment;
  }

  /** URL of a preview: the primary host of its first exposed resource. */
  async function urlOf(environmentId: string): Promise<string | undefined> {
    for (const resource of await repositories.resources.listByEnvironment(environmentId)) {
      const url = await primaryUrl(repositories, resource.id, dependencies.edgeHttpsPort);
      if (url) return url;
    }
    return undefined;
  }

  /** Whether a deployment of the preview was ever activated (NTA-93), and its URL. */
  async function livenessOf(environmentId: string): Promise<PreviewLiveness> {
    for (const resource of await repositories.resources.listByEnvironment(environmentId)) {
      const deployments = await repositories.deployments.listByResource(resource.id, 50);
      if (deployments.some(deployment => deployment.activatedAt))
        return { activated: true, url: await urlOf(environmentId) };
    }
    return { activated: false };
  }

  async function list(projectId: string): Promise<Preview[]> {
    await find.project(projectId);
    const environments = await repositories.environments.listPreviews(projectId);
    const pending = await repositories.pendingTriggers.listPullRequests(projectId);
    const numbers = new Set<number>([
      ...environments.flatMap(environment => (environment.preview ? [environment.preview.pullRequest] : [])),
      ...pending.flatMap(entry => (entry.prNumber ? [entry.prNumber] : [])),
    ]);
    const previews: Preview[] = [];
    for (const pullRequest of [...numbers].toSorted((a, b) => a - b)) {
      const environment = environments.find(entry => entry.preview?.pullRequest === pullRequest);
      const own = pending.filter(entry => entry.prNumber === pullRequest);
      const live = environment ? await livenessOf(environment.id) : undefined;
      previews.push(describePreview(projectId, pullRequest, environment, own, live));
    }
    return previews;
  }

  /**
   * Drops the pending triggers of the pull request, then deletes its preview (I33): running
   * deployments are cancelled, the GitHub deployments go `inactive` before the rows go, and the
   * volumes are deleted. False when the pull request had neither.
   */
  async function destroy(projectId: string, pullRequest: number, cause: PreviewDestroyCause): Promise<boolean> {
    const pending = (await repositories.pendingTriggers.listPullRequests(projectId)).filter(
      entry => entry.prNumber === pullRequest
    );
    for (const entry of pending) {
      const taken = await repositories.pendingTriggers.take(entry.id);
      if (taken)
        await bus?.emit("trigger.dropped", {
          pendingTriggerId: taken.id,
          resourceId: taken.resourceId,
          commitSha: taken.commitSha,
          ref: taken.ref,
          reason: taken.reason,
          ...(taken.prNumber ? { prNumber: taken.prNumber } : {}),
          cause: cause === "expired" ? "expired" : "closed",
        });
    }
    const environment = await previewOf(projectId, pullRequest);
    if (!environment) return pending.length > 0;
    if (environment.status === "deleting") return true;
    const resources = await repositories.resources.listByEnvironment(environment.id);
    await options.deletion.deleteEnvironment(environment.id, {
      force: true,
      volumes: "delete-all",
      beforeCleanup: async () => {
        const { reporting } = options;
        if (!reporting) return;
        for (const resource of resources)
          for (const deployment of await repositories.deployments.listByResource(resource.id, 50))
            await reporting.report(deployment.id, "inactive");
      },
      afterCleanup: async () => {
        await bus?.emit("preview.destroyed", {
          projectId,
          environmentId: environment.id,
          slug: environment.slug,
          pullRequest,
          cause,
        });
      },
    });
    return true;
  }

  /** The TTL sweeper (M3-F): previews without activity past their expiry go. */
  async function sweep(now?: Date): Promise<number> {
    let removed = 0;
    for (const environment of await repositories.environments.listExpiredPreviews(now)) {
      if (!environment.preview) continue;
      if (await destroy(environment.projectId, environment.preview.pullRequest, "expired")) removed += 1;
    }
    return removed;
  }

  return { previewOf, ensure, list, destroy, sweep, urlOf };
}

export type PreviewService = ReturnType<typeof createPreviewService>;
