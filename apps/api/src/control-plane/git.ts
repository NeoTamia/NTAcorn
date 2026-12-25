import {
  AcornError,
  type CreateDeployTrigger,
  type CreateGitAppManifest,
  type DeployTrigger,
  type DeployTriggerList,
  type GitApp,
  type GitAppCallbackQuery,
  type GitAppManifestResult,
  type GitInstallationList,
  type GitRepositoryList,
  type GitWebhookRequest,
  type Preview,
  type PreviewList,
  type PreviewPolicy,
  type PutPreviewPolicy,
  type PutRepositoryLink,
  type RepositoryLink,
  type UpdateDeployTrigger,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "./types";

type Accepted = { status: "accepted" };

const notImplemented = (): never => {
  throw new AcornError("NOT_IMPLEMENTED", "The Git integration is not implemented yet");
};

/**
 * GitHub App, repository links, deploy triggers, previews and webhooks (spec M3 4). Skeleton of the
 * M3 foundation: every operation answers 501 until lot Q implements it on the Git repositories,
 * a GitProvider (lot P) and the webhook queue.
 */
export function createGitService(_dependencies: ControlPlaneDependencies) {
  return {
    /** Manifest and single-use state; the state authenticates the callback. */
    createAppManifest: async (_input: CreateGitAppManifest): Promise<GitAppManifestResult> => notImplemented(),
    /** Outside the admin guard: converts the code, stores the App with its secrets encrypted (M3-C). */
    completeAppManifest: async (_query: GitAppCallbackQuery): Promise<GitApp> => notImplemented(),
    app: async (): Promise<GitApp> => notImplemented(),
    removeApp: async (): Promise<Accepted> => notImplemented(),
    installations: async (): Promise<GitInstallationList> => notImplemented(),
    /** `installationId` is the GitHub installation id. */
    installationRepositories: async (_installationId: number): Promise<GitRepositoryList> => notImplemented(),

    repositoryLink: async (_resourceId: string): Promise<RepositoryLink> => notImplemented(),
    linkRepository: async (_resourceId: string, _input: PutRepositoryLink): Promise<RepositoryLink> => notImplemented(),
    unlinkRepository: async (_resourceId: string): Promise<Accepted> => notImplemented(),

    triggers: async (_resourceId: string): Promise<DeployTriggerList> => notImplemented(),
    /** TRIGGER_PATTERN_INVALID on a bad glob (validateTriggerPattern). */
    createTrigger: async (_resourceId: string, _input: CreateDeployTrigger): Promise<DeployTrigger> => notImplemented(),
    updateTrigger: async (_triggerId: string, _input: UpdateDeployTrigger): Promise<DeployTrigger> => notImplemented(),
    removeTrigger: async (_triggerId: string): Promise<Accepted> => notImplemented(),

    previewPolicy: async (_projectId: string): Promise<PreviewPolicy> => notImplemented(),
    putPreviewPolicy: async (_projectId: string, _input: PutPreviewPolicy): Promise<PreviewPolicy> => notImplemented(),
    previews: async (_projectId: string): Promise<PreviewList> => notImplemented(),
    /** I34: lets the pending preview of a fork's pull request go. */
    approvePreview: async (_projectId: string, _pullRequest: number): Promise<Preview> => notImplemented(),
    destroyPreview: async (_projectId: string, _pullRequest: number): Promise<Accepted> => notImplemented(),

    /**
     * POST /webhooks/github, outside the admin guard: verifies the HMAC of the raw body, records the
     * delivery id (I31), queues the events on Redis and answers 202 at once.
     */
    receiveWebhook: async (_request: GitWebhookRequest): Promise<Accepted> => notImplemented(),
  };
}

export type GitService = ReturnType<typeof createGitService>;
