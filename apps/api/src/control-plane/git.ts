import {
  AcornError,
  validateTriggerPattern,
  type Authorizer,
  type CreateDeployTrigger,
  type CreateGitAppManifest,
  type DeployTrigger,
  type DeployTriggerList,
  type GitApp,
  type GitAppCallbackQuery,
  type GitAppManifestResult,
  type GitInstallationList,
  type GitRepository,
  type GitRepositoryList,
  type GitWebhookRequest,
  type Preview,
  type PreviewList,
  type Principal,
  type ProjectGitInstallation,
  type ProjectGitInstallationList,
  type PreviewPolicy,
  type PutPreviewPolicy,
  type PutRepositoryLink,
  type RepositoryLink,
  type ResourceSpec,
  type UpdateDeployTrigger,
} from "@neotamia/ntacorn-contracts";
import { errorFields } from "../logger";
import { platformHostOf } from "./hosts";
import type { PreviewService } from "./previews";
import type { TriggerEngine } from "./triggers";
import { ensureActive, type ControlPlaneDependencies, type GitDependencies, type Lookups } from "./types";

type Accepted = { status: "accepted" };
const ACCEPTED: Accepted = { status: "accepted" };
const GITHUB_WEB_URL = "https://github.com";

const notConfigured = () => new AcornError("GIT_APP_NOT_CONFIGURED", "No GitHub App is configured on this instance");
const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function ensureLinkable(spec: ResourceSpec): void {
  if (!("source" in spec))
    throw new AcornError("UNSUPPORTED_RESOURCE_TYPE", `Resources of type ${spec.type} have no source to link`);
}

/**
 * GitHub App, repository links, deploy triggers, previews and webhooks (spec M3 4). Secrets of the
 * App and of the preview basic auth are never returned: the repositories only expose them decrypted
 * to the provider and the edge.
 */
export function createGitService(
  dependencies: ControlPlaneDependencies,
  find: Lookups,
  services: { engine: TriggerEngine; previews: PreviewService; authorizer: Authorizer }
) {
  const { repositories, bus, log } = dependencies;
  const { engine, previews, authorizer } = services;

  const git = (): GitDependencies => {
    if (!dependencies.git) throw notConfigured();
    return dependencies.git;
  };
  const appOrFail = async (): Promise<GitApp> => {
    const app = await repositories.gitApps.get("github");
    if (!app) throw notConfigured();
    return app;
  };
  const triggerOrFail = async (triggerId: string): Promise<DeployTrigger> => {
    const trigger = await repositories.deployTriggers.findById(triggerId);
    if (!trigger) throw new AcornError("NOT_FOUND", `Trigger ${triggerId} not found`);
    return trigger;
  };

  /** The repository's `clone_url` from GitHub, else the web URL form when GitHub cannot be asked. */
  async function cloneUrlOf(link: RepositoryLink): Promise<string> {
    try {
      const url = await git().setup.cloneUrl(link.installationId, link);
      if (url && /^(https|file):\/\//.test(url)) return url;
    } catch (error) {
      log("warn", "git.clone_url_unknown", errorFields(error));
    }
    return `${(git().webUrl ?? GITHUB_WEB_URL).replace(/\/+$/, "")}/${link.owner}/${link.repo}.git`;
  }

  /** The GitSource of a linked resource: clone URL of the repository, path, and the link (M3). */
  function linkedSpec(spec: ResourceSpec, link: RepositoryLink, url: string): ResourceSpec {
    ensureLinkable(spec);
    if (!("source" in spec)) return spec;
    const previous = spec.source.kind === "git" ? spec.source : undefined;
    return {
      ...spec,
      source: {
        kind: "git",
        repository: {
          url,
          ref: previous?.repository.ref ?? link.defaultBranch,
          ...(link.path ? { path: link.path } : {}),
          // The installation token replaces a stored credential.
          repositoryLinkId: link.id,
        },
        ...(previous?.build ? { build: previous.build } : {}),
      },
    } as ResourceSpec;
  }

  /** Writes the resource spec without optimistic concurrency: the link owns these source fields. */
  async function saveSpec(resourceId: string, change: (spec: ResourceSpec) => ResourceSpec): Promise<void> {
    const resource = await find.resource(resourceId);
    const updated = await repositories.resources.update(
      resourceId,
      { spec: change(resource.spec) },
      resource.specVersion,
      {
        platformHost: await platformHostOf(repositories, find, resource.environmentId, resource.slug),
      }
    );
    if (!updated) throw new AcornError("SPEC_VERSION_CONFLICT", "The resource changed meanwhile: retry");
    const { environment } = await find.lineage(updated);
    await bus?.emit("resource.updated", {
      projectId: environment.projectId,
      environmentId: environment.id,
      resourceId: updated.id,
      slug: updated.slug,
      type: updated.type,
    });
  }

  /**
   * The cached repository of an installation, refreshed once from GitHub when it is not there.
   * `mayUse` says whether the caller may link that repository of that installation (lot J7, M13):
   * GIT_INSTALLATION_NOT_ALLOWED when only installations it may not use reach the repository.
   */
  async function accessibleRepository(
    input: PutRepositoryLink,
    mayUse: (installationId: number, repoId: number) => Promise<boolean>
  ) {
    const candidates = input.installationId
      ? [await repositories.gitInstallations.findByInstallationId(input.installationId)]
      : await repositories.gitInstallations.findByRepository(input.owner, input.repo);
    let refused: string | undefined;
    for (const installation of candidates) {
      if (!installation || installation.suspendedAt) continue;
      const cached = (list: GitRepository[]) =>
        list.find(entry => sameName(entry.owner, input.owner) && sameName(entry.repo, input.repo));
      let repository = cached(installation.repositories);
      if (!repository?.defaultBranch) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- one installation after the other, first match wins
          const listed = await git().setup.installationRepositories(installation.installationId);
          // oxlint-disable-next-line no-await-in-loop -- the cache of the installation being looked at
          await repositories.gitInstallations.updateRepositories(installation.installationId, { added: listed });
          repository = cached(listed) ?? repository;
        } catch (error) {
          log("warn", "git.installation_sync_failed", errorFields(error));
        }
      }
      if (!repository) continue;
      // oxlint-disable-next-line no-await-in-loop -- checked only for an installation that reaches the repository
      if (await mayUse(installation.installationId, repository.repoId)) return { installation, repository };
      refused ??= installation.accountLogin;
    }
    if (refused)
      throw new AcornError(
        "GIT_INSTALLATION_NOT_ALLOWED",
        `The installation of the GitHub App on ${refused} is not allowed for this project: an owner or an admin ` +
          "allows it in the project's settings"
      );
    throw new AcornError(
      "REPOSITORY_NOT_ACCESSIBLE",
      `No installation of the GitHub App gives access to ${input.owner}/${input.repo}`
    );
  }

  /**
   * Who may link which repository to a resource of the project (lot J7, M13): owners and admins
   * (and the static administrator token) any repository the App reaches; anyone else, those of the
   * installations the project allows, and the repository the resource is already linked to.
   */
  async function linkPolicy(principal: Principal, projectId: string, current: RepositoryLink | null) {
    if (authorizer.can(principal, "manageGit", "GitApp")) return async () => true;
    return async (installationId: number, repoId: number) =>
      (current?.installationId === installationId && current.repoId === repoId) ||
      repositories.projectInstallations.isAllowed(projectId, installationId);
  }

  async function checkTemplate(projectId: string, environmentId: string | undefined): Promise<void> {
    if (!environmentId) return;
    const environment = await find.environment(environmentId);
    if (environment.projectId !== projectId || environment.kind !== "permanent")
      throw new AcornError("VALIDATION_ERROR", "The template is a permanent environment of the project");
  }

  /**
   * Security review L12: a new App replaces the old one with its installations and repository
   * links, so the manifest flow only runs while none is configured; the admin removes it first.
   */
  async function ensureNoApp(): Promise<void> {
    if (await repositories.gitApps.get("github"))
      throw new AcornError(
        "CONFIG_CONFLICT",
        "A GitHub App is already configured: remove it before setting up another"
      );
  }

  return {
    /** Manifest and single-use state; the state authenticates the callback. */
    async createAppManifest(input: CreateGitAppManifest): Promise<GitAppManifestResult> {
      const { setup, states } = git();
      const publicUrl = dependencies.publicUrl;
      if (!publicUrl)
        throw new AcornError(
          "UNSUPPORTED",
          "ACORN_PUBLIC_URL is required: GitHub sends the webhooks and the callback there"
        );
      await ensureNoApp();
      const instance = await repositories.instance.get();
      const name = input.name ?? `NTAcorn ${instance?.baseDomain ?? "instance"}`.slice(0, 34).trim();
      const manifest = setup.manifest({ name, publicUrl });
      const { state, expiresAt } = await states.issue();
      return {
        url: setup.creationUrl({ ...(input.organization ? { organization: input.organization } : {}), state }),
        manifest,
        state,
        expiresAt,
      };
    },
    /** Outside the admin guard: spends the state, converts the code, stores the App encrypted (M3-C). */
    async completeAppManifest(query: GitAppCallbackQuery): Promise<GitApp> {
      const { setup, states } = git();
      if (!(await states.take(query.state)))
        throw new AcornError("UNAUTHORIZED", "The manifest state is unknown, expired or already used");
      await ensureNoApp();
      const conversion = await setup.convert(query.code);
      const app = await repositories.gitApps.save({ provider: "github", ...conversion });
      log("info", "git.app_configured");
      return app;
    },
    app: () => appOrFail(),
    async removeApp(): Promise<Accepted> {
      if (!(await repositories.gitApps.remove("github"))) throw notConfigured();
      log("info", "git.app_removed");
      return ACCEPTED;
    },
    async installations(): Promise<GitInstallationList> {
      await appOrFail();
      return { items: await repositories.gitInstallations.list() };
    },
    /** `installationId` is the GitHub installation id. */
    async installationRepositories(installationId: number): Promise<GitRepositoryList> {
      await appOrFail();
      const installation = await repositories.gitInstallations.findByInstallationId(installationId);
      if (!installation) throw new AcornError("NOT_FOUND", `Installation ${installationId} not found`);
      return { items: installation.repositories };
    },

    /** Lot J7 (M13): the installations whose repositories the project's admins may link. */
    async projectInstallations(projectId: string): Promise<ProjectGitInstallationList> {
      await find.project(projectId);
      return { items: await repositories.projectInstallations.list(projectId) };
    },
    async allowInstallation(projectId: string, installationId: number): Promise<ProjectGitInstallation> {
      ensureActive(await find.project(projectId), "project");
      await appOrFail();
      const allowed = await repositories.projectInstallations.allow(projectId, installationId);
      log("info", "git.installation_allowed", { projectId, installationId });
      return allowed;
    },
    /** Links already made through the installation stay: only new links need it. */
    async denyInstallation(projectId: string, installationId: number): Promise<Accepted> {
      await find.project(projectId);
      if (!(await repositories.projectInstallations.deny(projectId, installationId)))
        throw new AcornError("NOT_FOUND", `Installation ${installationId} is not allowed for this project`);
      log("info", "git.installation_denied", { projectId, installationId });
      return ACCEPTED;
    },

    async repositoryLink(resourceId: string): Promise<RepositoryLink> {
      await find.resource(resourceId);
      const link = await repositories.repositoryLinks.findByResource(resourceId);
      if (!link) throw new AcornError("NOT_FOUND", `Resource ${resourceId} has no linked repository`);
      return link;
    },
    async linkRepository(resourceId: string, input: PutRepositoryLink, principal: Principal): Promise<RepositoryLink> {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      // Checked first, so a refused link leaves nothing behind.
      ensureLinkable(resource.spec);
      git();
      await appOrFail();
      const { environment } = await find.lineage(resource);
      const current = await repositories.repositoryLinks.findByResource(resourceId);
      const { installation, repository } = await accessibleRepository(
        input,
        await linkPolicy(principal, environment.projectId, current)
      );
      const link = await repositories.repositoryLinks.put(resourceId, {
        installationId: installation.installationId,
        owner: repository.owner,
        repo: repository.repo,
        repoId: repository.repoId,
        defaultBranch: repository.defaultBranch ?? "main",
        path: input.path,
      });
      const url = await cloneUrlOf(link);
      await saveSpec(resourceId, spec => linkedSpec(spec, link, url));
      return link;
    },
    async unlinkRepository(resourceId: string): Promise<Accepted> {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      if (!(await repositories.repositoryLinks.remove(resourceId)))
        throw new AcornError("NOT_FOUND", `Resource ${resourceId} has no linked repository`);
      // The resource keeps its clone URL, without the link nor its installation token.
      await saveSpec(resourceId, spec => {
        if (!("source" in spec) || spec.source.kind !== "git") return spec;
        const { repositoryLinkId: _link, ...repository } = spec.source.repository;
        return { ...spec, source: { ...spec.source, repository } } as ResourceSpec;
      });
      return ACCEPTED;
    },

    async triggers(resourceId: string): Promise<DeployTriggerList> {
      await find.resource(resourceId);
      return { items: await repositories.deployTriggers.listByResource(resourceId) };
    },
    /** TRIGGER_PATTERN_INVALID on a bad glob (validateTriggerPattern). */
    async createTrigger(resourceId: string, input: CreateDeployTrigger): Promise<DeployTrigger> {
      const resource = await find.resource(resourceId);
      ensureActive(resource, "resource");
      // A resource lives in one environment, which is what its triggers deploy (deviation 66).
      if (input.environmentId && input.environmentId !== resource.environmentId)
        throw new AcornError("VALIDATION_ERROR", "A trigger deploys the environment of its resource");
      const [problem] = validateTriggerPattern(input.pattern);
      if (problem) throw new AcornError("TRIGGER_PATTERN_INVALID", problem.message, { path: problem.path });
      return repositories.deployTriggers.create(resourceId, { ...input, environmentId: resource.environmentId });
    },
    async updateTrigger(triggerId: string, input: UpdateDeployTrigger): Promise<DeployTrigger> {
      await triggerOrFail(triggerId);
      const updated = await repositories.deployTriggers.update(triggerId, input);
      if (!updated) throw new AcornError("NOT_FOUND", `Trigger ${triggerId} not found`);
      return updated;
    },
    async removeTrigger(triggerId: string): Promise<Accepted> {
      if (!(await repositories.deployTriggers.remove(triggerId)))
        throw new AcornError("NOT_FOUND", `Trigger ${triggerId} not found`);
      return ACCEPTED;
    },

    async previewPolicy(projectId: string): Promise<PreviewPolicy> {
      await find.project(projectId);
      return repositories.previewPolicies.get(projectId);
    },
    /** Replaces the whole policy; a basic auth without password keeps the stored one of the same user. */
    async putPreviewPolicy(projectId: string, input: PutPreviewPolicy): Promise<PreviewPolicy> {
      ensureActive(await find.project(projectId), "project");
      await checkTemplate(projectId, input.templateEnvironmentId);
      return repositories.previewPolicies.put(projectId, input);
    },
    previews: async (projectId: string): Promise<PreviewList> => ({ items: await previews.list(projectId) }),
    /** I34: lets the pending preview of a fork's pull request go. */
    approvePreview: (projectId: string, pullRequest: number, headSha: string): Promise<Preview> =>
      engine.approve(projectId, pullRequest, headSha),
    async destroyPreview(projectId: string, pullRequest: number): Promise<Accepted> {
      await find.project(projectId);
      if (!(await previews.destroy(projectId, pullRequest, "manual")))
        throw new AcornError("NOT_FOUND", `Pull request #${pullRequest} has no preview`);
      return ACCEPTED;
    },

    /**
     * POST /webhooks/github, outside the admin guard: verifies the HMAC of the raw body, records the
     * delivery id (I31), queues the events on Redis and answers 202 at once. A redelivery is
     * accepted and ignored; a delivery that could not be queued is released for GitHub's retry.
     */
    async receiveWebhook(request: GitWebhookRequest): Promise<Accepted> {
      const { provider, events: queue } = git();
      const verified = await provider.verifyWebhook(request);
      if (!verified.ok) {
        const codes = new Set(verified.error.map(entry => entry.code));
        if (codes.has("WEBHOOK_SIGNATURE_INVALID"))
          throw new AcornError("WEBHOOK_SIGNATURE_INVALID", "The webhook signature does not match");
        if (codes.has("GIT_APP_NOT_CONFIGURED")) throw notConfigured();
        throw new AcornError("VALIDATION_ERROR", verified.error[0]?.message ?? "The webhook cannot be read");
      }
      const event = request.headers.get("x-github-event") ?? "unknown";
      const deliveryId = request.headers.get("x-github-delivery") ?? verified.value[0]?.deliveryId;
      if (!deliveryId) throw new AcornError("VALIDATION_ERROR", "The webhook has no delivery id");
      if (!queue) throw new AcornError("RUNTIME_UNAVAILABLE", "The webhook queue is not configured (REDIS_URL)");
      // L10: the HMAC covers the body, not the delivery id, so the body is deduplicated too.
      const bodySha256 = new Bun.CryptoHasher("sha256").update(request.body).digest("hex");
      if (!(await repositories.webhookDeliveries.record({ deliveryId, provider: "github", event, bodySha256 }))) {
        log("info", "git.webhook_redelivered");
        return ACCEPTED;
      }
      const first = verified.value[0];
      await bus?.emit("git.event.received", {
        provider: "github",
        deliveryId,
        event,
        ...(first?.installationId ? { installationId: first.installationId } : {}),
        ...(first && "repository" in first ? { repoId: first.repository.repoId } : {}),
      });
      if (verified.value.length === 0) return ACCEPTED;
      try {
        await queue.enqueue({ deliveryId, event, events: verified.value });
      } catch (error) {
        // Forgotten, so that GitHub's redelivery is handled (I31).
        await repositories.webhookDeliveries.release(deliveryId);
        log("error", "git.webhook_queue_failed", errorFields(error));
        throw new AcornError("RUNTIME_UNAVAILABLE", "The webhook could not be queued: redeliver it");
      }
      return ACCEPTED;
    },

    /** The trigger engine, for the Git worker and the tests. */
    engine,
  };
}

export type GitService = ReturnType<typeof createGitService>;
