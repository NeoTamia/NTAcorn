import {
  WEBHOOK_DELIVERY_RETENTION_MS,
  type CreateDeployTrigger,
  type DeployTrigger,
  type ExternalDeploymentStore,
  type GitApp,
  type GitAppCredentials,
  type GitInstallation,
  type GitAccountType,
  type GitProviderKind,
  type GitRepository,
  type PendingTrigger,
  type PendingTriggerWait,
  type PreviewPolicy,
  type ProjectGitInstallation,
  type PutPreviewPolicy,
  type RepositoryLink,
  type TriggerKind,
  type UpdateDeployTrigger,
  type ExternalDeployment,
} from "@neotamia/ntacorn-contracts";
import { and, eq, lt, or, sql } from "drizzle-orm";
import type { Database } from "../client";
import { webhookDeliveries } from "../schema";
import type { SecretCipher } from "./cipher";
import {
  createExternalDeploymentRepository,
  createPendingTriggerRepository,
  createPreviewPolicyRepository,
} from "./git-gates";
import {
  createDeployTriggerRepository,
  createGitAppRepository,
  createGitInstallationRepository,
  createProjectInstallationRepository,
  createRepositoryLinkRepository,
} from "./git-links";

// Repositories of the Git integration (spec M3 2): the App and its installations, repository links
// and triggers (git-links.ts), preview policies, pending triggers and provider deployments
// (git-gates.ts), webhook deliveries (I31, below). Secret columns are encrypted with the instance
// cipher (Q8, M3-C) and `gitSecretContext` as associated data: a ciphertext copied to another row or
// column no longer decrypts.

/** Associated data of a secret column of the Git tables, for SecretCipher.encrypt and decrypt. */
export const gitSecretContext = (
  table: "git_apps" | "preview_policies",
  id: string,
  column: "private_key" | "webhook_secret" | "client_secret" | "basic_auth"
): string => `${table}/${id}/${column}`;

/** What the manifest conversion returns, secrets in clear: the repository encrypts them. */
export interface SaveGitAppInput {
  provider: GitProviderKind;
  appId: number;
  slug: string;
  htmlUrl: string;
  clientId: string;
  ownerLogin?: string | undefined;
  privateKeyPem: string;
  webhookSecret: string;
  clientSecret: string;
}

export interface GitAppRepository {
  /**
   * Stores the App of the provider, replacing a previous one (M3-A), its secrets encrypted.
   * UNSUPPORTED without the instance key (ACORN_SECRET_KEY_FILE).
   */
  save(input: SaveGitAppInput): Promise<GitApp>;
  get(provider: GitProviderKind): Promise<GitApp | null>;
  /** Decrypted secrets, for the GitProvider only: never returned by the API nor logged. */
  credentials(provider: GitProviderKind): Promise<GitAppCredentials | null>;
  /** Installations and the repository links through them cascade. */
  remove(provider: GitProviderKind): Promise<boolean>;
}

export interface UpsertGitInstallationInput {
  gitAppId: string;
  /** GitHub installation id. */
  installationId: number;
  accountLogin: string;
  accountType: GitAccountType;
  suspendedAt?: Date | null | undefined;
  /** Replaces the cache when given. */
  repositories?: GitRepository[] | undefined;
}

export interface GitInstallationRepository {
  /** Inserts or updates by GitHub installation id (`installation.created`, resynchronization). */
  upsert(input: UpsertGitInstallationInput): Promise<GitInstallation>;
  /** By account login. */
  list(): Promise<GitInstallation[]>;
  findByInstallationId(installationId: number): Promise<GitInstallation | null>;
  /** Installations whose repository cache holds `owner/repo` (case-insensitive). */
  findByRepository(owner: string, repo: string): Promise<GitInstallation[]>;
  /** `installation_repositories`: adds and removes cached repositories, by GitHub repository id. */
  updateRepositories(
    installationId: number,
    change: { added?: GitRepository[] | undefined; removed?: number[] | undefined }
  ): Promise<GitInstallation | null>;
  /** `suspend` (a date) and `unsuspend` (null). */
  setSuspended(installationId: number, suspendedAt: Date | null): Promise<GitInstallation | null>;
  /** `installation.deleted`: the repository links through it cascade. */
  remove(installationId: number): Promise<boolean>;
}

/** Lot J7 (M13): the installations a project may link repositories from. */
export interface ProjectInstallationRepository {
  /** By account login. */
  list(projectId: string): Promise<ProjectGitInstallation[]>;
  /** Idempotent. NOT_FOUND for an installation or a project the instance does not know. */
  allow(projectId: string, installationId: number): Promise<ProjectGitInstallation>;
  /** False when it was not allowed. Links already made through it stay. */
  deny(projectId: string, installationId: number): Promise<boolean>;
  isAllowed(projectId: string, installationId: number): Promise<boolean>;
}

export interface PutRepositoryLinkInput {
  installationId: number;
  owner: string;
  repo: string;
  repoId: number;
  defaultBranch: string;
  path?: string | undefined;
}

export interface RepositoryLinkRepository {
  /** Creates or replaces the link of the resource (I30). RESOURCE_NOT_FOUND, REPOSITORY_NOT_ACCESSIBLE. */
  put(resourceId: string, input: PutRepositoryLinkInput): Promise<RepositoryLink>;
  findById(linkId: string): Promise<RepositoryLink | null>;
  findByResource(resourceId: string): Promise<RepositoryLink | null>;
  /** Every link of a GitHub repository (M3-K): what a webhook of that repository may deploy. */
  listByRepoId(repoId: number): Promise<RepositoryLink[]>;
  /** Follows a rename (`repository.renamed`, or a webhook carrying a new name for the same repoId). */
  renameRepository(repoId: number, name: { owner: string; repo: string }): Promise<number>;
  remove(resourceId: string): Promise<boolean>;
}

/** A trigger that matched, with the link it came through. */
export interface MatchedTrigger {
  trigger: DeployTrigger;
  link: RepositoryLink;
}

export interface DeployTriggerRepository {
  /** `environmentId` is the resource's (checked by the API). Unique by resource, kind and pattern. */
  create(resourceId: string, input: CreateDeployTrigger & { environmentId: string }): Promise<DeployTrigger>;
  listByResource(resourceId: string): Promise<DeployTrigger[]>;
  findById(triggerId: string): Promise<DeployTrigger | null>;
  update(triggerId: string, input: UpdateDeployTrigger): Promise<DeployTrigger | null>;
  /** Its pending triggers cascade. */
  remove(triggerId: string): Promise<boolean>;
  /**
   * Enabled triggers of `kind` on the resources linked to the repository, with their link. The
   * engine filters them with matchTriggerPattern on the short ref name.
   */
  listForRepository(repoId: number, kind: TriggerKind): Promise<MatchedTrigger[]>;
}

export interface PreviewPolicyRepository {
  /** The stored policy, or the defaults (disabled) when the project has none. */
  get(projectId: string): Promise<PreviewPolicy>;
  /** Replaces the policy; the basic auth password is encrypted, an absent one is kept. */
  put(projectId: string, input: PutPreviewPolicy): Promise<PreviewPolicy>;
  /** Clear basic auth, for the edge route of the previews only. */
  basicAuth(projectId: string): Promise<{ user: string; password: string } | null>;
}

export type PendingTriggerInput = Omit<PendingTrigger, "id" | "createdAt">;

export interface PendingTriggerRepository {
  /**
   * Inserts the pending trigger, or replaces the one of the same resource and ref (I35), in one
   * statement. Returns the stored row and the one it replaced, for `trigger.dropped`.
   */
  upsert(input: PendingTriggerInput): Promise<{ pending: PendingTrigger; replaced: PendingTrigger | null }>;
  findById(pendingTriggerId: string): Promise<PendingTrigger | null>;
  /** Pending triggers on the commit, for a CI event (I35: the exact head SHA). */
  listByCommit(commitSha: string): Promise<PendingTrigger[]>;
  /** Oldest first, for the 60 s CI poll and the approvals list. */
  listWaiting(waitingFor: PendingTriggerWait, options?: { limit?: number | undefined }): Promise<PendingTrigger[]>;
  /** Pull request triggers of the project's resources (GET /projects/:projectId/previews). */
  listPullRequests(projectId: string): Promise<PendingTrigger[]>;
  /** Deletes and returns it: only one caller fires or drops a pending trigger. */
  take(pendingTriggerId: string): Promise<PendingTrigger | null>;
  /** Deletes the expired ones and returns them. */
  takeExpired(now?: Date): Promise<PendingTrigger[]>;
  /**
   * NTA-115: true when a pull request deployment of one of the project's resources ran the commit,
   * so a fork's head was approved (I34): another deployment may then fetch it by its SHA.
   */
  pullRequestDeployed(projectId: string, commitSha: string): Promise<boolean>;
}

export interface ExternalDeploymentRepository extends ExternalDeploymentStore {
  /** Provider deployments of the environment's resources, for `inactive` when a preview goes (I33). */
  listByEnvironment(environmentId: string, provider: GitProviderKind): Promise<ExternalDeployment[]>;
}

export interface WebhookDeliveryRepository {
  /**
   * True the first time a delivery id, and the SHA-256 of its body when given (security review
   * L10), are seen within the retention (I31); false for a redelivery, or for a body already
   * received under another id. Entries older than the retention count as new again. Concurrent
   * deliveries of the same id or body get exactly one true.
   */
  record(
    input: { deliveryId: string; provider: GitProviderKind; event: string; bodySha256?: string | undefined },
    options?: { retentionMs?: number | undefined }
  ): Promise<boolean>;
  /** Forgets a delivery that could not be queued, so that GitHub's redelivery is handled. */
  release(deliveryId: string): Promise<void>;
  /** Deletes the deliveries older than the retention, on the database clock. Returns how many. */
  purge(options?: { retentionMs?: number | undefined }): Promise<number>;
}

/** Received before the retention, on the database clock: every API instance agrees on it. */
const olderThan = (retentionMs: number) =>
  lt(webhookDeliveries.receivedAt, sql`now() - (${retentionMs}::float8 * interval '1 millisecond')`);

export function createWebhookDeliveryRepository(db: Database): WebhookDeliveryRepository {
  return {
    async record(input, options) {
      const retentionMs = options?.retentionMs ?? WEBHOOK_DELIVERY_RETENTION_MS;
      // What is past the retention is forgotten first; then the insert wins only when neither the
      // id nor the body is known (any unique conflict returns no row), atomically.
      const same = input.bodySha256
        ? or(eq(webhookDeliveries.deliveryId, input.deliveryId), eq(webhookDeliveries.bodySha256, input.bodySha256))
        : eq(webhookDeliveries.deliveryId, input.deliveryId);
      await db.delete(webhookDeliveries).where(and(same, olderThan(retentionMs)));
      const rows = await db
        .insert(webhookDeliveries)
        .values({
          deliveryId: input.deliveryId,
          provider: input.provider,
          event: input.event,
          bodySha256: input.bodySha256 ?? null,
        })
        .onConflictDoNothing()
        .returning({ deliveryId: webhookDeliveries.deliveryId });
      return rows.length === 1;
    },
    async release(deliveryId) {
      await db.delete(webhookDeliveries).where(eq(webhookDeliveries.deliveryId, deliveryId));
    },
    async purge(options) {
      const rows = await db
        .delete(webhookDeliveries)
        .where(olderThan(options?.retentionMs ?? WEBHOOK_DELIVERY_RETENTION_MS))
        .returning({ deliveryId: webhookDeliveries.deliveryId });
      return rows.length;
    },
  };
}

export interface GitRepositories {
  gitApps: GitAppRepository;
  gitInstallations: GitInstallationRepository;
  repositoryLinks: RepositoryLinkRepository;
  projectInstallations: ProjectInstallationRepository;
  deployTriggers: DeployTriggerRepository;
  previewPolicies: PreviewPolicyRepository;
  pendingTriggers: PendingTriggerRepository;
  externalDeployments: ExternalDeploymentRepository;
  webhookDeliveries: WebhookDeliveryRepository;
}

export function createGitRepositories(db: Database, cipher: SecretCipher | undefined): GitRepositories {
  return {
    gitApps: createGitAppRepository(db, cipher),
    gitInstallations: createGitInstallationRepository(db),
    repositoryLinks: createRepositoryLinkRepository(db),
    projectInstallations: createProjectInstallationRepository(db),
    deployTriggers: createDeployTriggerRepository(db),
    previewPolicies: createPreviewPolicyRepository(db, cipher),
    pendingTriggers: createPendingTriggerRepository(db),
    externalDeployments: createExternalDeploymentRepository(db),
    webhookDeliveries: createWebhookDeliveryRepository(db),
  };
}
