import {
  AcornError,
  DEFAULT_PREVIEW_MAX_CONCURRENT,
  DEFAULT_PREVIEW_TTL,
  validateTriggerPattern,
  type CreateDeployTrigger,
  type CreateGitAppManifest,
  type DeployTrigger,
  type GitApp,
  type GitInstallation,
  type Preview,
  type PreviewPolicy,
  type ProjectGitInstallation,
  type PutPreviewPolicy,
  type PutRepositoryLink,
  type RepositoryLink,
} from "@neotamia/ntacorn-contracts";
import type { GitService } from "../../../../api/src/control-plane/git";
import type { FakeState } from "./fake-control-plane";

// A Git service for the API app in memory, standing in for lot Q's (the skeleton on `dev` answers
// 501). It keeps the rules of the contracts the CLI relies on: secrets kept apart and never returned,
// TRIGGER_PATTERN_INVALID, REPOSITORY_NOT_ACCESSIBLE, GIT_APP_NOT_CONFIGURED.

const NOW = new Date("2026-12-25T10:00:00.000Z");
let counter = 0;
const uuid = () => `0194f5a0-0000-7000-9000-${String(++counter).padStart(12, "0")}`;
export const SHA = "a".repeat(40);
/** Never returned by the fake: tests check that no output carries it. */
export const MANIFEST_STATE = "state-".repeat(6);

export interface GitState {
  app?: GitApp;
  installations: GitInstallation[];
  links: RepositoryLink[];
  /** Lot J7: the installations each project may link repositories from. */
  allowed: ProjectGitInstallation[];
  triggers: DeployTrigger[];
  /** The password is stored beside the policy, as the API keeps it encrypted beside its row. */
  policies: Map<string, { policy: PreviewPolicy; password?: string }>;
  previews: Preview[];
  manifests: CreateGitAppManifest[];
}

export const createGitState = (): GitState => ({
  installations: [],
  links: [],
  allowed: [],
  triggers: [],
  policies: new Map(),
  previews: [],
  manifests: [],
});

/** The App, installed on the neotamia organization with two repositories. */
export function addGitApp(git: GitState): GitApp {
  const app: GitApp = {
    id: uuid(),
    provider: "github",
    appId: 4242,
    slug: "ntacorn-acorn-test",
    htmlUrl: "https://github.test/apps/ntacorn-acorn-test",
    clientId: "Iv1.0123456789abcdef",
    ownerLogin: "neotamia",
    createdAt: NOW,
    updatedAt: NOW,
  };
  git.app = app;
  git.installations.push(
    {
      id: uuid(),
      gitAppId: app.id,
      installationId: 101,
      accountLogin: "neotamia",
      accountType: "Organization",
      repositories: [
        {
          repoId: 9001,
          owner: "neotamia",
          repo: "shop",
          fullName: "neotamia/shop",
          private: true,
          defaultBranch: "main",
        },
        { repoId: 9002, owner: "neotamia", repo: "docs", fullName: "neotamia/docs", private: false },
      ],
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: uuid(),
      gitAppId: app.id,
      installationId: 102,
      accountLogin: "octo",
      accountType: "User",
      suspendedAt: new Date("2026-12-25T11:00:00.000Z"),
      repositories: [],
      createdAt: NOW,
      updatedAt: NOW,
    }
  );
  return app;
}

export function addPreview(git: GitState, projectId: string, fields: Partial<Preview> & { pullRequest: number }) {
  const preview: Preview = {
    projectId,
    state: "active",
    slug: `pr-${fields.pullRequest}`,
    headRef: "feature/cart",
    headSha: SHA,
    fork: false,
    createdAt: NOW,
    ...fields,
  };
  git.previews.push(preview);
  return preview;
}

const notFound = (message: string) => new AcornError("NOT_FOUND", message);

export function createFakeGitService(state: FakeState, git: GitState): Partial<GitService> {
  const requireApp = () => {
    if (!git.app) throw new AcornError("GIT_APP_NOT_CONFIGURED", "The instance has no GitHub App");
    return git.app;
  };
  const resource = (resourceId: string) => {
    const found = state.resources.find(item => item.id === resourceId);
    if (!found) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
    return found;
  };
  const project = (projectId: string) => {
    if (!state.projects.some(item => item.id === projectId))
      throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
  };
  const policyOf = (projectId: string): PreviewPolicy =>
    git.policies.get(projectId)?.policy ?? {
      projectId,
      enabled: false,
      ttl: DEFAULT_PREVIEW_TTL,
      requireCiPass: true,
      maxConcurrent: DEFAULT_PREVIEW_MAX_CONCURRENT,
    };

  return {
    async createAppManifest(input: CreateGitAppManifest) {
      git.manifests.push(input);
      const owner = input.organization ? `organizations/${input.organization}/` : "";
      const name = input.name ?? "NTAcorn acorn.test";
      return {
        url: `https://github.test/${owner}settings/apps/new?state=${MANIFEST_STATE}`,
        manifest: {
          name,
          url: "https://acorn.test",
          hook_attributes: { url: "https://acorn.test/api/v1/webhooks/github" },
          redirect_url: "https://acorn.test/api/v1/git/github/app/callback",
          public: false,
          default_permissions: { contents: "read", deployments: "write" },
          default_events: ["push", "pull_request"],
        },
        state: MANIFEST_STATE,
        expiresAt: new Date("2026-12-25T11:00:00.000Z"),
      };
    },
    app: async () => requireApp(),
    async removeApp() {
      requireApp();
      delete git.app;
      git.installations = [];
      git.links = [];
      return { status: "accepted" as const };
    },
    async installations() {
      requireApp();
      return { items: git.installations };
    },
    async installationRepositories(installationId: number) {
      const installation = git.installations.find(item => item.installationId === installationId);
      if (!installation) throw notFound(`Installation ${installationId} not found`);
      return { items: installation.repositories };
    },

    async repositoryLink(resourceId: string) {
      resource(resourceId);
      const link = git.links.find(item => item.resourceId === resourceId);
      if (!link) throw notFound("The resource has no linked repository");
      return link;
    },
    async projectInstallations(projectId: string) {
      project(projectId);
      return { items: git.allowed.filter(item => item.projectId === projectId) };
    },
    async allowInstallation(projectId: string, installationId: number) {
      project(projectId);
      requireApp();
      const installation = git.installations.find(item => item.installationId === installationId);
      if (!installation) throw notFound(`Installation ${installationId} not found`);
      const existing = git.allowed.find(item => item.projectId === projectId && item.installationId === installationId);
      if (existing) return existing;
      const allowed: ProjectGitInstallation = {
        projectId,
        installationId,
        accountLogin: installation.accountLogin,
        accountType: installation.accountType,
        createdAt: NOW,
      };
      git.allowed.push(allowed);
      return allowed;
    },
    async denyInstallation(projectId: string, installationId: number) {
      project(projectId);
      const before = git.allowed.length;
      git.allowed = git.allowed.filter(item => item.projectId !== projectId || item.installationId !== installationId);
      if (git.allowed.length === before)
        throw notFound(`Installation ${installationId} is not allowed for this project`);
      return { status: "accepted" as const };
    },
    async linkRepository(resourceId: string, input: PutRepositoryLink) {
      resource(resourceId);
      requireApp();
      const fullName = `${input.owner}/${input.repo}`.toLowerCase();
      const installation = git.installations.find(
        item =>
          (input.installationId === undefined || item.installationId === input.installationId) &&
          item.repositories.some(repository => repository.fullName.toLowerCase() === fullName)
      );
      const repository = installation?.repositories.find(item => item.fullName.toLowerCase() === fullName);
      if (!installation || !repository)
        throw new AcornError("REPOSITORY_NOT_ACCESSIBLE", `No installation reaches ${input.owner}/${input.repo}`);
      git.links = git.links.filter(item => item.resourceId !== resourceId);
      const link: RepositoryLink = {
        id: uuid(),
        resourceId,
        installationId: installation.installationId,
        owner: repository.owner,
        repo: repository.repo,
        repoId: repository.repoId,
        defaultBranch: repository.defaultBranch ?? "main",
        ...(input.path === undefined ? {} : { path: input.path }),
        createdAt: NOW,
        updatedAt: NOW,
      };
      git.links.push(link);
      return link;
    },
    async unlinkRepository(resourceId: string) {
      resource(resourceId);
      if (!git.links.some(item => item.resourceId === resourceId)) throw notFound("No linked repository");
      git.links = git.links.filter(item => item.resourceId !== resourceId);
      return { status: "accepted" as const };
    },

    async triggers(resourceId: string) {
      resource(resourceId);
      return { items: git.triggers.filter(item => item.resourceId === resourceId) };
    },
    async createTrigger(resourceId: string, input: CreateDeployTrigger) {
      const target = resource(resourceId);
      const [problem] = validateTriggerPattern(input.pattern);
      if (problem) throw new AcornError("TRIGGER_PATTERN_INVALID", problem.message);
      const trigger: DeployTrigger = {
        id: uuid(),
        resourceId,
        kind: input.kind,
        pattern: input.pattern,
        environmentId: target.environmentId,
        requireCiPass: input.requireCiPass ?? true,
        enabled: input.enabled ?? true,
        createdAt: NOW,
        updatedAt: NOW,
      };
      git.triggers.push(trigger);
      return trigger;
    },
    async removeTrigger(triggerId: string) {
      if (!git.triggers.some(item => item.id === triggerId)) throw notFound(`Trigger ${triggerId} not found`);
      git.triggers = git.triggers.filter(item => item.id !== triggerId);
      return { status: "accepted" as const };
    },

    async previewPolicy(projectId: string) {
      project(projectId);
      return policyOf(projectId);
    },
    async putPreviewPolicy(projectId: string, input: PutPreviewPolicy) {
      project(projectId);
      const stored = git.policies.get(projectId);
      let password = stored?.password;
      let basicAuth: PreviewPolicy["basicAuth"];
      if (input.basicAuth) {
        if (input.basicAuth.password === undefined && stored?.policy.basicAuth?.user !== input.basicAuth.user)
          throw new AcornError("VALIDATION_ERROR", "A new basic auth user needs a password");
        password = input.basicAuth.password ?? password;
        basicAuth = { user: input.basicAuth.user };
      } else password = undefined;
      const policy: PreviewPolicy = {
        projectId,
        enabled: input.enabled,
        ttl: input.ttl ?? DEFAULT_PREVIEW_TTL,
        requireCiPass: input.requireCiPass ?? true,
        maxConcurrent: input.maxConcurrent ?? DEFAULT_PREVIEW_MAX_CONCURRENT,
        ...(input.templateEnvironmentId === undefined ? {} : { templateEnvironmentId: input.templateEnvironmentId }),
        ...(basicAuth ? { basicAuth } : {}),
        updatedAt: NOW,
      };
      git.policies.set(projectId, password === undefined ? { policy } : { policy, password });
      return policy;
    },
    async previews(projectId: string) {
      project(projectId);
      return { items: git.previews.filter(item => item.projectId === projectId) };
    },
    async approvePreview(projectId: string, pullRequest: number, headSha: string) {
      const preview = git.previews.find(item => item.projectId === projectId && item.pullRequest === pullRequest);
      if (!preview) throw notFound(`No preview for pull request ${pullRequest}`);
      if (preview.headSha !== headSha)
        throw new AcornError("CONFIG_CONFLICT", `Pull request #${pullRequest} now points at ${preview.headSha}`);
      if (preview.state === "awaiting_approval") preview.state = "waiting_ci";
      return preview;
    },
    async destroyPreview(projectId: string, pullRequest: number) {
      const preview = git.previews.find(item => item.projectId === projectId && item.pullRequest === pullRequest);
      if (!preview) throw notFound(`No preview for pull request ${pullRequest}`);
      preview.state = "deleting";
      return { status: "accepted" as const };
    },
  };
}
