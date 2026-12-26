import { Type, type Static, type StaticDecode } from "typebox";
import {
  DateTimeSchema,
  DurationSchema,
  IdSchema,
  SlugSchema,
  TimestampStringSchema,
  issue,
  type Issue,
  type Result,
} from "./common";
import type { DeploymentRecord } from "./ports";

// Git integration of M3 (spec M3 2, 3): one GitHub App per instance, its installations, the
// repository linked to a resource, deploy triggers, preview policies, the CI gate and the GitHub
// Deployments API. GitHub ids (App, installation, repository) are integers; NTAcorn ids are UUIDs.
// Secrets of the App (private key, webhook secret, client secret) and the preview basic auth
// password are encrypted at rest (M3-C, Q8) and never returned by the API.

const strict = { additionalProperties: false } as const;
/** A GitHub numeric id (App, installation, repository, deployment). */
const GitHubId = Type.Integer({ minimum: 1 });
/** Full commit SHA: 40 hex characters (SHA-1), 64 for SHA-256 repositories. */
export const CommitShaSchema = Type.String({ pattern: "^[0-9a-f]{40}([0-9a-f]{24})?$" });
const Login = Type.String({ minLength: 1, maxLength: 100 });
const RepoName = Type.String({ minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9._-]+$" });
const GitRef = Type.String({ minLength: 1, maxLength: 255 });

export const GitProviderKindSchema = Type.Enum(["github"]);
export type GitProviderKind = Static<typeof GitProviderKindSchema>;

export const GitAccountTypeSchema = Type.Enum(["User", "Organization", "Enterprise"]);
export type GitAccountType = Static<typeof GitAccountTypeSchema>;

// Defaults of spec M3 (M3-F, M3-H, I31), shared by the API, the CLI and the fakes.
/** Preview environments are removed after this much inactivity (M3-F): 7 days. */
export const DEFAULT_PREVIEW_TTL = "168h";
export const DEFAULT_PREVIEW_MAX_CONCURRENT = 10;
/** A trigger waiting for the CI is dropped after 24 h (spec M3 2). */
export const PENDING_TRIGGER_TTL_MS = 86_400_000;
/** The CI gate polls the combined state at this period when no CI event arrives (spec M3 5). */
export const CI_POLL_INTERVAL_MS = 60_000;
/** A webhook delivery id is remembered 7 days (I31). */
export const WEBHOOK_DELIVERY_RETENTION_MS = 604_800_000;
/** Environment variable holding the preview URL in preview environments (NTA-25). */
export const PREVIEW_URL_ENV = "PREVIEW_URL";

/**
 * Permissions and events of the App manifest (spec M3 4). Deployments is the only write
 * permission: NTAcorn reads code and CI results and reports deployments.
 */
export const GITHUB_APP_PERMISSIONS = {
  contents: "read",
  metadata: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
  deployments: "write",
} as const;
/** `installation` and `installation_repositories` are always sent to an App and cannot be listed. */
export const GITHUB_APP_EVENTS = ["push", "pull_request", "check_suite", "check_run", "status"] as const;
/** Webhook events NTAcorn handles (spec M3 1). Others are acknowledged and ignored. */
export const GITHUB_WEBHOOK_EVENTS = [...GITHUB_APP_EVENTS, "installation", "installation_repositories"] as const;

/** Slug of the preview environment of a pull request (M3-F). */
export const previewEnvironmentSlug = (pullRequest: number): string => `pr-${pullRequest}`;
/** Name of the GitHub environment of a preview deployment (spec M3 5). */
export const previewEnvironmentName = (pullRequest: number): string => `preview/pr-${pullRequest}`;

// Entities (spec M3 2), as the API returns them. Timestamps are listed in API_TIMESTAMP_KEYS.

/** The App of the instance. Its private key, webhook secret and client secret are never returned. */
export const GitAppSchema = Type.Object(
  {
    id: IdSchema,
    provider: GitProviderKindSchema,
    appId: GitHubId,
    slug: Type.String({ minLength: 1, maxLength: 100 }),
    htmlUrl: Type.String({ pattern: "^https?://", maxLength: 2048 }),
    clientId: Type.String({ minLength: 1, maxLength: 100 }),
    /** Owner of the App on GitHub (the administrator's user or an organization). */
    ownerLogin: Type.Optional(Login),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type GitApp = StaticDecode<typeof GitAppSchema>;

/**
 * Clear secrets of the App, for the GitProvider only: returned by the database (decrypted with the
 * instance key), never by the API, never logged.
 */
export interface GitAppCredentials {
  appId: number;
  clientId: string;
  /** PEM as GitHub hands it out (PKCS#1 "RSA PRIVATE KEY"), or PKCS#8. */
  privateKeyPem: string;
  webhookSecret: string;
  clientSecret: string;
}

/** A repository an installation gives access to (cached on the installation). */
export const GitRepositorySchema = Type.Object(
  {
    /** GitHub repository id, stable across renames. */
    repoId: GitHubId,
    owner: Login,
    repo: RepoName,
    /** `owner/repo`. */
    fullName: Type.String({ minLength: 3, maxLength: 201 }),
    private: Type.Boolean(),
    defaultBranch: Type.Optional(GitRef),
  },
  strict
);
export type GitRepository = Static<typeof GitRepositorySchema>;

export const GitInstallationSchema = Type.Object(
  {
    id: IdSchema,
    gitAppId: IdSchema,
    /** GitHub installation id. */
    installationId: GitHubId,
    accountLogin: Login,
    accountType: GitAccountTypeSchema,
    suspendedAt: Type.Optional(DateTimeSchema),
    /** Cache refreshed by the installation webhooks; `GET /git/installations/:id/repositories` reads it. */
    repositories: Type.Array(GitRepositorySchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type GitInstallation = StaticDecode<typeof GitInstallationSchema>;

/**
 * Repository a resource builds from (I30): a resource has at most one, a repository may serve
 * several resources (M3-K). The resource's GitSource names it through `repositoryLinkId`.
 */
export const RepositoryLinkSchema = Type.Object(
  {
    id: IdSchema,
    resourceId: IdSchema,
    /** GitHub installation id the clone and status tokens are minted for. */
    installationId: GitHubId,
    owner: Login,
    repo: RepoName,
    /** GitHub repository id: links survive a rename. */
    repoId: GitHubId,
    defaultBranch: GitRef,
    /** Monorepo subdirectory holding paas.yaml and the build context. */
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type RepositoryLink = StaticDecode<typeof RepositoryLinkSchema>;

export const TriggerKindSchema = Type.Enum(["branch", "tag"]);
export type TriggerKind = Static<typeof TriggerKindSchema>;

/** Deploys a resource when a branch or tag matching `pattern` is pushed (NTA-21, M3-E). */
export const DeployTriggerSchema = Type.Object(
  {
    id: IdSchema,
    resourceId: IdSchema,
    kind: TriggerKindSchema,
    /** Glob on the short branch or tag name, see matchTriggerPattern. */
    pattern: Type.String({ minLength: 1, maxLength: 255 }),
    /** Environment deployed: the resource's own environment. */
    environmentId: IdSchema,
    /** Waits for every check run and the combined status of the commit (M3-H). */
    requireCiPass: Type.Boolean(),
    enabled: Type.Boolean(),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type DeployTrigger = StaticDecode<typeof DeployTriggerSchema>;

/**
 * Preview environments of a project (NTA-15, M3-F). Absent from the database means the defaults:
 * disabled, TTL DEFAULT_PREVIEW_TTL, CI required, DEFAULT_PREVIEW_MAX_CONCURRENT previews.
 */
export const PreviewPolicySchema = Type.Object(
  {
    projectId: IdSchema,
    enabled: Type.Boolean(),
    /** Environment the previews copy. Absent: `staging` when it exists, otherwise `production`. */
    templateEnvironmentId: Type.Optional(IdSchema),
    /** Inactivity after which a preview is removed. */
    ttl: DurationSchema,
    /** The password is stored encrypted and never returned. */
    basicAuth: Type.Optional(Type.Object({ user: Type.String({ minLength: 1, maxLength: 100 }) }, strict)),
    requireCiPass: Type.Boolean(),
    maxConcurrent: Type.Integer({ minimum: 1, maximum: 100 }),
    updatedAt: Type.Optional(DateTimeSchema),
  },
  strict
);
export type PreviewPolicy = StaticDecode<typeof PreviewPolicySchema>;

export const PendingTriggerReasonSchema = Type.Enum(["push", "tag", "pull_request"]);
export type PendingTriggerReason = Static<typeof PendingTriggerReasonSchema>;
/**
 * What a trigger waits for: the CI (M3-H) or, for a pull request from a fork, an administrator's
 * approval (I34, `acorn preview approve`).
 */
export const PendingTriggerWaitSchema = Type.Enum(["ci", "approval"]);
export type PendingTriggerWait = Static<typeof PendingTriggerWaitSchema>;

/**
 * A matched trigger held until its gate opens (M3-H), with no deployment row yet. A new push of the
 * same ref replaces it (I35). `environmentId` for a branch or tag trigger, `prNumber` for a preview.
 */
export const PendingTriggerSchema = Type.Object(
  {
    id: IdSchema,
    resourceId: IdSchema,
    /** The trigger that matched; absent for a pull request. */
    triggerId: Type.Optional(IdSchema),
    environmentId: Type.Optional(IdSchema),
    prNumber: Type.Optional(Type.Integer({ minimum: 1 })),
    commitSha: CommitShaSchema,
    /** Full ref: `refs/heads/<branch>`, `refs/tags/<tag>` or `refs/pull/<n>/head`. */
    ref: GitRef,
    reason: PendingTriggerReasonSchema,
    waitingFor: PendingTriggerWaitSchema,
    createdAt: DateTimeSchema,
    expiresAt: DateTimeSchema,
  },
  strict
);
export type PendingTrigger = StaticDecode<typeof PendingTriggerSchema>;

/** GitHub deployment states (Deployments API). */
export const EXTERNAL_DEPLOYMENT_STATES = [
  "queued",
  "pending",
  "in_progress",
  "success",
  "failure",
  "error",
  "inactive",
] as const;
export const ExternalDeploymentStateSchema = Type.Enum(EXTERNAL_DEPLOYMENT_STATES);
export type ExternalDeploymentState = Static<typeof ExternalDeploymentStateSchema>;

/** States a DeploymentStatusReporter reports after `started` (spec M3 3). */
export const ReportedDeploymentStateSchema = Type.Enum(["in_progress", "success", "failure", "error", "inactive"]);
export type ReportedDeploymentState = Static<typeof ReportedDeploymentStateSchema>;

/** The provider deployment that mirrors an NTAcorn deployment (NTA-19). */
export const ExternalDeploymentSchema = Type.Object(
  {
    deploymentId: IdSchema,
    provider: GitProviderKindSchema,
    /** GitHub deployment id, as a string. */
    externalId: Type.String({ minLength: 1, maxLength: 100 }),
    /** GitHub environment: the environment slug, or `preview/pr-<n>`. */
    environmentName: Type.String({ minLength: 1, maxLength: 255 }),
    lastState: ExternalDeploymentStateSchema,
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type ExternalDeployment = StaticDecode<typeof ExternalDeploymentSchema>;

/**
 * A preview of a pull request, as `GET /projects/:projectId/previews` lists it. `deploying` (NTA-93):
 * its environment exists, but none of its deployments has been activated yet.
 */
export const PreviewStateSchema = Type.Enum(["awaiting_approval", "waiting_ci", "deploying", "active", "deleting"]);
export type PreviewState = Static<typeof PreviewStateSchema>;

export const PreviewSchema = Type.Object(
  {
    projectId: IdSchema,
    pullRequest: Type.Integer({ minimum: 1 }),
    state: PreviewStateSchema,
    /** `pr-<n>`. */
    slug: SlugSchema,
    /** Absent until the preview is created (fork awaiting approval, CI pending). */
    environmentId: Type.Optional(IdSchema),
    headRef: GitRef,
    headSha: CommitShaSchema,
    fork: Type.Boolean(),
    /** Primary preview URL, also injected as PREVIEW_URL. Given once a deployment is active (NTA-93). */
    url: Type.Optional(Type.String({ maxLength: 2048 })),
    expiresAt: Type.Optional(DateTimeSchema),
    createdAt: Type.Optional(DateTimeSchema),
  },
  strict
);
export type Preview = StaticDecode<typeof PreviewSchema>;

// Normalized webhook events (spec M3 3): what GitProvider.verifyWebhook hands to the trigger engine.
// JSON documents (ISO strings, no Date) so the webhook queue carries them as they are.

const EventRepositorySchema = Type.Object(
  {
    repoId: GitHubId,
    owner: Login,
    repo: RepoName,
    defaultBranch: Type.Optional(GitRef),
    /** Pushes to a fork never reach the App; on a pull request this is the base repository. */
    private: Type.Optional(Type.Boolean()),
  },
  strict
);
export type GitEventRepository = Static<typeof EventRepositorySchema>;

const EventBase = {
  provider: GitProviderKindSchema,
  /** `X-GitHub-Delivery`: the idempotency key (I31). */
  deliveryId: Type.String({ minLength: 1, maxLength: 100 }),
  /** GitHub installation the event came through; absent for an App-level event. */
  installationId: Type.Optional(GitHubId),
  /** Login of the user who caused the event. */
  sender: Type.Optional(Login),
};

/** A branch push (`refs/heads/*`). `deleted` pushes carry the zero SHA and trigger nothing. */
export const GitPushEventSchema = Type.Object(
  {
    type: Type.Literal("push"),
    ...EventBase,
    repository: EventRepositorySchema,
    ref: GitRef,
    branch: GitRef,
    headSha: CommitShaSchema,
    beforeSha: Type.Optional(CommitShaSchema),
    deleted: Type.Boolean(),
    at: Type.Optional(TimestampStringSchema),
  },
  strict
);

/** A tag push (`refs/tags/*`), normalized from a `push` event. */
export const GitTagEventSchema = Type.Object(
  {
    type: Type.Literal("tag"),
    ...EventBase,
    repository: EventRepositorySchema,
    ref: GitRef,
    tag: GitRef,
    headSha: CommitShaSchema,
    deleted: Type.Boolean(),
    at: Type.Optional(TimestampStringSchema),
  },
  strict
);

export const PullRequestActionSchema = Type.Enum(["opened", "synchronize", "reopened", "closed"]);
export type PullRequestAction = Static<typeof PullRequestActionSchema>;

/** Other pull request actions (labels, edits...) are dropped by the provider. */
export const GitPullRequestEventSchema = Type.Object(
  {
    type: Type.Literal("pull_request"),
    ...EventBase,
    action: PullRequestActionSchema,
    /** Base repository: where the App is installed and the previews are reported. */
    repository: EventRepositorySchema,
    number: Type.Integer({ minimum: 1 }),
    headSha: CommitShaSchema,
    headRef: GitRef,
    baseRef: GitRef,
    /** The head branch lives in another repository (I34): no automatic preview. */
    fork: Type.Boolean(),
    /** On `closed`: merged or only closed. */
    merged: Type.Optional(Type.Boolean()),
    title: Type.Optional(Type.String({ maxLength: 1024 })),
    htmlUrl: Type.Optional(Type.String({ maxLength: 2048 })),
  },
  strict
);

export const CiStateSchema = Type.Enum(["pending", "success", "failure"]);
export type CiState = Static<typeof CiStateSchema>;

/**
 * A CI result on a commit, from `check_suite`, `check_run` or `status`. `state` is what this event
 * says; the gate decides on GitProvider.combinedCiState for the exact head SHA (I35).
 */
export const GitCiEventSchema = Type.Object(
  {
    type: Type.Literal("ci"),
    ...EventBase,
    repository: EventRepositorySchema,
    sha: CommitShaSchema,
    state: CiStateSchema,
    source: Type.Enum(["check_suite", "check_run", "status"]),
    /** Check run name or status context. */
    name: Type.Optional(Type.String({ maxLength: 255 })),
  },
  strict
);

export const InstallationActionSchema = Type.Enum([
  "created",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted",
  "repositories_added",
  "repositories_removed",
]);
export type InstallationAction = Static<typeof InstallationActionSchema>;

/** `installation` and `installation_repositories` events. */
export const GitInstallationEventSchema = Type.Object(
  {
    type: Type.Literal("installation"),
    ...EventBase,
    action: InstallationActionSchema,
    installationId: GitHubId,
    account: Type.Object({ login: Login, type: GitAccountTypeSchema }, strict),
    /** Repositories of `created` and `repositories_added`. */
    repositoriesAdded: Type.Optional(Type.Array(GitRepositorySchema)),
    /** Repositories of `repositories_removed`. */
    repositoriesRemoved: Type.Optional(Type.Array(Type.Object({ repoId: GitHubId, fullName: Type.String() }, strict))),
  },
  strict
);

export const NormalizedGitEventSchema = Type.Union([
  GitPushEventSchema,
  GitTagEventSchema,
  GitPullRequestEventSchema,
  GitCiEventSchema,
  GitInstallationEventSchema,
]);
export type NormalizedGitEvent = Static<typeof NormalizedGitEventSchema>;
export type GitPushEvent = Static<typeof GitPushEventSchema>;
export type GitTagEvent = Static<typeof GitTagEventSchema>;
export type GitPullRequestEvent = Static<typeof GitPullRequestEventSchema>;
export type GitCiEvent = Static<typeof GitCiEventSchema>;
export type GitInstallationEvent = Static<typeof GitInstallationEventSchema>;

// Ports (spec M3 3). GitHub only in M3 (M3-I): other providers implement the same ports on demand.

/** Short-lived clone credential: kept in memory, passed to the fetcher or agent.build, never stored. */
export interface GitCloneCredential {
  username: string;
  token: string;
  expiresAt: Date;
}

export interface GitWebhookRequest {
  headers: Headers;
  /** The raw body: the HMAC covers these exact bytes. */
  body: Uint8Array;
}

export interface GitProvider {
  readonly kind: GitProviderKind;
  /**
   * Checks the HMAC signature in constant time (I31), then normalizes the payload. An invalid or
   * missing signature is an error with code WEBHOOK_SIGNATURE_INVALID. Events NTAcorn ignores
   * (`ping`, other pull request actions) give an empty list.
   */
  verifyWebhook(request: GitWebhookRequest): Promise<Result<NormalizedGitEvent[], Issue[]>>;
  /** Installation token for the link's repository. Throws REPOSITORY_NOT_ACCESSIBLE. */
  cloneCredential(link: RepositoryLink): Promise<GitCloneCredential>;
  /** Every check run and the combined status of `sha`: success only when all succeeded (M3-H). */
  combinedCiState(link: RepositoryLink, sha: string): Promise<CiState>;
  /** A file at `sha` without a clone (paas.yaml), relative to the repository root. Null when absent. */
  readFile(link: RepositoryLink, sha: string, path: string): Promise<string | null>;
}

/**
 * Mirrors NTAcorn deployments on the provider (GitHub Deployments API, NTA-19). A bus subscriber:
 * its errors never fail a deployment.
 */
export interface DeploymentStatusReporter {
  /** Creates the provider deployment for the commit of `deployment.sourceRef`. */
  started(input: { deployment: DeploymentRecord; environmentName: string; transient: boolean }): Promise<void>;
  /** Adds a status to the provider deployment of `deploymentId`; nothing when there is none. */
  updated(input: {
    deploymentId: string;
    state: ReportedDeploymentState;
    environmentUrl?: string | undefined;
    logUrl?: string | undefined;
  }): Promise<void>;
}

/**
 * What a reporter persists (implemented by the API on the database): the repository of a
 * deployment and the provider deployment that mirrors it.
 */
export interface ExternalDeploymentStore {
  /** Link of the resource the deployment belongs to, null when the resource has none. */
  linkForDeployment(deploymentId: string): Promise<RepositoryLink | null>;
  find(deploymentId: string, provider: GitProviderKind): Promise<ExternalDeployment | null>;
  /** Inserts or updates by (deploymentId, provider). */
  save(record: {
    deploymentId: string;
    provider: GitProviderKind;
    externalId: string;
    environmentName: string;
    lastState: ExternalDeploymentState;
  }): Promise<ExternalDeployment>;
}

// Trigger patterns (NTA-21): globs on the short branch or tag name. `*` matches any characters but
// `/`, `**` any characters including `/`, `?` one character but `/`. Anything else is literal.

const FORBIDDEN_PATTERN = /[\s~^:\\[\]]/;
const hasControlCharacter = (value: string) =>
  [...value].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

/** Rules of `git check-ref-format`, as far as they apply to a glob. Code TRIGGER_PATTERN_INVALID. */
export function validateTriggerPattern(pattern: string, path = "/pattern"): Issue[] {
  const invalid = (message: string) => [issue(path, "TRIGGER_PATTERN_INVALID", message)];
  if (pattern.length === 0 || pattern.length > 255) return invalid("A pattern holds 1 to 255 characters");
  if (FORBIDDEN_PATTERN.test(pattern) || hasControlCharacter(pattern))
    return invalid("A pattern cannot hold spaces, control characters or any of ~ ^ : \\ [ ]");
  if (pattern.startsWith("refs/")) return invalid("Use the short branch or tag name, without refs/");
  if (pattern.startsWith("/") || pattern.endsWith("/") || pattern.includes("//"))
    return invalid("A pattern cannot start or end with / nor hold //");
  if (pattern.includes("..") || pattern.includes("@{")) return invalid("A pattern cannot hold .. or @{");
  if (pattern.startsWith("-")) return invalid("A pattern cannot start with -");
  if (/\*{3,}/.test(pattern)) return invalid("Use * or **, not more stars");
  return [];
}

/**
 * A state of the matcher: what it consumes (`char`, `?` any but `/`, `any` anything), where it goes
 * then (`next`), whether it may repeat (`loop`) and the states it reaches without consuming (`skip`).
 */
interface GlobState {
  consumes: { char: string } | "?" | "any" | undefined;
  loop: boolean;
  skip: number[];
}

const patternCache = new Map<string, GlobState[]>();

/**
 * The glob as a non-deterministic automaton, simulated state set by state set: the cost is the
 * pattern length times the name length, never exponential. A backtracking RegExp of `**a**a**ac`
 * took minutes on a 100-character branch name, in the API process (finding M9).
 */
function patternStates(pattern: string): GlobState[] {
  const cached = patternCache.get(pattern);
  if (cached) return cached;
  const states: GlobState[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    const here = states.length;
    if (char === "*" && pattern[index + 1] === "*") {
      if (pattern[index + 2] === "/") {
        // `a/**/b` also matches `a/b`: either skip `**/`, or anything then `/`.
        states.push({ consumes: undefined, loop: false, skip: [here + 1, here + 3] });
        states.push({ consumes: "any", loop: true, skip: [here + 2] });
        states.push({ consumes: { char: "/" }, loop: false, skip: [] });
        index += 2;
      } else {
        states.push({ consumes: "any", loop: true, skip: [here + 1] });
        index += 1;
      }
    } else if (char === "*") states.push({ consumes: "?", loop: true, skip: [here + 1] });
    else if (char === "?") states.push({ consumes: "?", loop: false, skip: [] });
    else states.push({ consumes: { char }, loop: false, skip: [] });
  }
  if (patternCache.size > 1000) patternCache.clear();
  patternCache.set(pattern, states);
  return states;
}

function consumes(state: GlobState, char: string): boolean {
  if (state.consumes === undefined) return false;
  if (state.consumes === "any") return true;
  if (state.consumes === "?") return char !== "/";
  return state.consumes.char === char;
}

/** The states reachable from `from` without consuming, `states.length` being the accepting one. */
function closure(states: GlobState[], from: Iterable<number>): Set<number> {
  const reached = new Set<number>();
  const pending = [...from];
  for (let state = pending.pop(); state !== undefined; state = pending.pop()) {
    if (reached.has(state)) continue;
    reached.add(state);
    for (const next of states[state]?.skip ?? []) pending.push(next);
  }
  return reached;
}

function globMatches(pattern: string, name: string): boolean {
  const states = patternStates(pattern);
  let current = closure(states, [0]);
  for (const char of name) {
    const next: number[] = [];
    for (const index of current) {
      const state = states[index];
      if (!state || !consumes(state, char)) continue;
      next.push(state.loop ? index : index + 1);
    }
    if (next.length === 0) return false;
    current = closure(states, next);
  }
  return current.has(states.length);
}

/** True when the short name (`main`, `release/1.2`, `v1.0.0`) matches a valid pattern. */
export function matchTriggerPattern(pattern: string, name: string): boolean {
  if (validateTriggerPattern(pattern).length > 0) return false;
  return globMatches(pattern, name);
}

/** Short branch or tag name of a full ref, or null for another kind of ref. */
export function shortRefName(ref: string): { kind: TriggerKind; name: string } | null {
  if (ref.startsWith("refs/heads/")) return { kind: "branch", name: ref.slice("refs/heads/".length) };
  if (ref.startsWith("refs/tags/")) return { kind: "tag", name: ref.slice("refs/tags/".length) };
  return null;
}

// API v1 bodies of spec M3 4 (implemented by lot Q).

const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);
/** A GitHub numeric id in a path: path parameters are strings, converted by the handler. */
const NumericParam = Type.String({ pattern: "^[1-9][0-9]{0,15}$" });

/** GitHub App manifest (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). */
export const GitHubAppManifestSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 34 }),
    url: Type.String({ maxLength: 2048 }),
    hook_attributes: Type.Object(
      { url: Type.String({ maxLength: 2048 }), active: Type.Optional(Type.Boolean()) },
      strict
    ),
    redirect_url: Type.String({ maxLength: 2048 }),
    callback_urls: Type.Optional(Type.Array(Type.String({ maxLength: 2048 }), { maxItems: 10 })),
    setup_url: Type.Optional(Type.String({ maxLength: 2048 })),
    description: Type.Optional(Type.String({ maxLength: 1024 })),
    public: Type.Boolean(),
    default_permissions: Type.Record(Type.String(), Type.Enum(["read", "write"])),
    default_events: Type.Array(Type.String()),
  },
  strict
);
export type GitHubAppManifest = Static<typeof GitHubAppManifestSchema>;

/** POST /git/github/app/manifest. */
export const CreateGitAppManifestSchema = Type.Object(
  {
    /** Creates the App under this organization instead of the administrator's account. */
    organization: Type.Optional(Login),
    /** App name on GitHub (unique there). Default `NTAcorn <instance base domain>`. */
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 34 })),
  },
  strict
);
export type CreateGitAppManifest = Static<typeof CreateGitAppManifestSchema>;

/**
 * The browser POSTs `manifest` (JSON) as a form field to `url`; GitHub then redirects to the
 * callback with `code` and `state`. `state` is single-use and authenticates the callback, which a
 * browser reaches without the admin token.
 */
export const GitAppManifestResultSchema = Type.Object(
  {
    url: Type.String({ pattern: "^https?://", maxLength: 2048 }),
    manifest: GitHubAppManifestSchema,
    state: Type.String({ minLength: 16, maxLength: 256 }),
    expiresAt: DateTimeSchema,
  },
  strict
);
export type GitAppManifestResult = StaticDecode<typeof GitAppManifestResultSchema>;

/** GET /git/github/app/callback, outside the admin guard. */
export const GitAppCallbackQuerySchema = Type.Object(
  {
    code: Type.String({ minLength: 1, maxLength: 256 }),
    state: Type.String({ minLength: 1, maxLength: 256 }),
  },
  // GitHub may add parameters (installation_id, setup_action) to the redirect.
  { additionalProperties: true }
);
export type GitAppCallbackQuery = Static<typeof GitAppCallbackQuerySchema>;

export const GitInstallationListSchema = list(GitInstallationSchema);
export type GitInstallationList = StaticDecode<typeof GitInstallationListSchema>;
/** `:installationId` is the GitHub installation id. */
export const GitInstallationParamsSchema = Type.Object({ installationId: NumericParam }, strict);

/**
 * An installation of the GitHub App whose repositories a project may link (lot J7, security review
 * M13, NTA-120). Owners and admins link any repository the App reaches; anyone else who links one to
 * a resource of the project needs its installation in this list, which owners and admins keep.
 */
export const ProjectGitInstallationSchema = Type.Object(
  {
    projectId: IdSchema,
    /** GitHub installation id. */
    installationId: GitHubId,
    accountLogin: Login,
    accountType: GitAccountTypeSchema,
    suspendedAt: Type.Optional(DateTimeSchema),
    /** When an owner or an admin allowed it. */
    createdAt: DateTimeSchema,
  },
  strict
);
export type ProjectGitInstallation = StaticDecode<typeof ProjectGitInstallationSchema>;
export const ProjectGitInstallationListSchema = list(ProjectGitInstallationSchema);
export type ProjectGitInstallationList = StaticDecode<typeof ProjectGitInstallationListSchema>;
/** `PUT` and `DELETE /projects/:projectId/git/installations/:installationId` (GitHub installation id). */
export const ProjectInstallationParamsSchema = Type.Object(
  { projectId: IdSchema, installationId: NumericParam },
  strict
);
export const GitRepositoryListSchema = list(GitRepositorySchema);
export type GitRepositoryList = Static<typeof GitRepositoryListSchema>;

/**
 * PUT /resources/:resourceId/repository. Without `installationId`, the API takes the installation
 * whose repositories include `owner/repo`; REPOSITORY_NOT_ACCESSIBLE when none does.
 */
export const PutRepositoryLinkSchema = Type.Object(
  {
    owner: Login,
    repo: RepoName,
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    installationId: Type.Optional(GitHubId),
  },
  strict
);
export type PutRepositoryLink = Static<typeof PutRepositoryLinkSchema>;

export const TriggerParamsSchema = Type.Object({ triggerId: IdSchema }, strict);
export const DeployTriggerListSchema = list(DeployTriggerSchema);
export type DeployTriggerList = StaticDecode<typeof DeployTriggerListSchema>;

/** POST /resources/:resourceId/triggers. TRIGGER_PATTERN_INVALID on a bad glob. */
export const CreateDeployTriggerSchema = Type.Object(
  {
    kind: TriggerKindSchema,
    pattern: Type.String({ minLength: 1, maxLength: 255 }),
    /** Default and only accepted value: the resource's environment. */
    environmentId: Type.Optional(IdSchema),
    /** `acorn trigger add --ignore-ci` sends false. */
    requireCiPass: Type.Optional(Type.Boolean({ default: true })),
    enabled: Type.Optional(Type.Boolean({ default: true })),
  },
  strict
);
export type CreateDeployTrigger = Static<typeof CreateDeployTriggerSchema>;

export const UpdateDeployTriggerSchema = Type.Object(
  {
    pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    requireCiPass: Type.Optional(Type.Boolean()),
    enabled: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateDeployTrigger = Static<typeof UpdateDeployTriggerSchema>;

/**
 * PUT /projects/:projectId/preview-policy: absent fields take the defaults. `basicAuth: null`
 * removes it; an absent `password` keeps the stored one for the same user.
 */
export const PutPreviewPolicySchema = Type.Object(
  {
    enabled: Type.Boolean(),
    templateEnvironmentId: Type.Optional(IdSchema),
    ttl: Type.Optional(DurationSchema),
    basicAuth: Type.Optional(
      Type.Union([
        Type.Object(
          {
            user: Type.String({ minLength: 1, maxLength: 100, pattern: "^[^:\\s]+$" }),
            password: Type.Optional(Type.String({ minLength: 8, maxLength: 256 })),
          },
          strict
        ),
        Type.Null(),
      ])
    ),
    requireCiPass: Type.Optional(Type.Boolean()),
    maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  strict
);
export type PutPreviewPolicy = Static<typeof PutPreviewPolicySchema>;

export const PreviewListSchema = list(PreviewSchema);
export type PreviewList = StaticDecode<typeof PreviewListSchema>;
export const PreviewParamsSchema = Type.Object({ projectId: IdSchema, pr: NumericParam }, strict);
/**
 * POST /projects/:projectId/previews/:pr/approve (NTA-114): the head commit the administrator
 * reviewed. Only that commit is released; a newer head answers CONFIG_CONFLICT and waits for an
 * approval of its own.
 */
export const ApprovePreviewSchema = Type.Object({ headSha: CommitShaSchema }, strict);
export type ApprovePreview = Static<typeof ApprovePreviewSchema>;

/**
 * Headers of POST /webhooks/github. All optional in the schema: a missing signature answers 401
 * WEBHOOK_SIGNATURE_INVALID, not a validation error.
 */
export const GitHubWebhookHeadersSchema = Type.Object({
  "x-github-event": Type.Optional(Type.String({ maxLength: 100 })),
  "x-github-delivery": Type.Optional(Type.String({ maxLength: 100 })),
  "x-hub-signature-256": Type.Optional(Type.String({ maxLength: 100 })),
});
