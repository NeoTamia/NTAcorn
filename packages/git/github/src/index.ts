// Public API of @neotamia/ntacorn-git-github (lot P, NTA-14, NTA-19): the GitHub App of the instance.
// No dependency (M3-B): the App JWT is RS256 through WebCrypto, webhook signatures HMAC SHA-256 with
// node:crypto, the REST API plain fetch with retries. Typed stubs of the foundation S5.
import type {
  CiState,
  DeploymentStatusReporter,
  ExternalDeploymentStore,
  GitAppCredentials,
  GitCloneCredential,
  GitHubAppManifest,
  GitProvider,
  Issue,
  NormalizedGitEvent,
  Result,
} from "@neotamia/ntacorn-contracts";

const notImplemented = (): never => {
  throw new Error("not implemented");
};

/** Base URLs. The fake GitHub of test-utils serves both on one origin. */
export interface GitHubEndpoints {
  /** REST API. Default https://api.github.com. */
  apiUrl?: string | undefined;
  /** Web pages (App creation from a manifest). Default https://github.com. */
  webUrl?: string | undefined;
}

/** How a request authenticates: the App JWT, an installation token, or nothing. */
export type GitHubAuth = { kind: "app" } | { kind: "installation"; installationId: number } | { kind: "none" };

export interface GitHubRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Path below apiUrl, `/repos/{owner}/{repo}` already filled. */
  path: string;
  auth: GitHubAuth;
  query?: Record<string, string> | undefined;
  body?: unknown;
}

export interface GitHubResponse<T> {
  status: number;
  data: T;
  headers: Headers;
}

export interface GitHubClientOptions extends GitHubEndpoints {
  /** Signs the App JWT and mints installation tokens. Null: GIT_APP_NOT_CONFIGURED. */
  credentials: () => Promise<GitAppCredentials | null>;
  /** Retries of a 429 or 5xx answer, honouring Retry-After. Default 3. */
  retries?: number | undefined;
  /** Tests replace the delay between retries. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
}

/** REST client with retries (spec M3 5). Errors are AcornError without token nor raw body. */
export interface GitHubClient {
  request<T>(request: GitHubRequest): Promise<GitHubResponse<T>>;
  /** Installation token, cached until 5 minutes before it expires. */
  installationToken(installationId: number): Promise<GitCloneCredential>;
  /** Drops a cached token (a 401 on it, an installation removed). */
  forgetInstallation(installationId: number): void;
}

export function createGitHubClient(_options: GitHubClientOptions): GitHubClient {
  return notImplemented();
}

/**
 * App JWT (RS256, WebCrypto): `iat` 60 s in the past against clock skew, `exp` at most 10 minutes
 * ahead, `iss` the App id. Accepts the PKCS#1 PEM GitHub hands out and PKCS#8.
 */
export async function createAppJwt(_input: { appId: number; privateKeyPem: string; now?: Date }): Promise<string> {
  return notImplemented();
}

/** `X-Hub-Signature-256` (`sha256=<hex>`) of the raw body, compared in constant time (I31). */
export function verifyWebhookSignature(_secret: string, _body: Uint8Array, _signature: string | null): boolean {
  return notImplemented();
}

/**
 * GitHub payload to NormalizedGitEvent: `push` gives `push` or `tag`, `pull_request` keeps opened,
 * synchronize, reopened and closed, `check_suite`, `check_run` and `status` give `ci`,
 * `installation` and `installation_repositories` give `installation`. Other events: empty list.
 */
export function normalizeWebhook(_input: {
  event: string;
  deliveryId: string;
  payload: unknown;
}): Result<NormalizedGitEvent[], Issue[]> {
  return notImplemented();
}

export interface AppManifestInput {
  /** App name on GitHub. */
  name: string;
  /** ACORN_PUBLIC_URL: the webhook and the callback hang below `<publicUrl>/api/v1`. */
  publicUrl: string;
}

/** Manifest with GITHUB_APP_PERMISSIONS and GITHUB_APP_EVENTS. */
export function buildAppManifest(_input: AppManifestInput): GitHubAppManifest {
  return notImplemented();
}

/** `<webUrl>/settings/apps/new?state=` or `<webUrl>/organizations/<org>/settings/apps/new?state=`. */
export function manifestCreationUrl(
  _input: GitHubEndpoints & { organization?: string | undefined; state: string }
): string {
  return notImplemented();
}

/** What `POST /app-manifests/{code}/conversions` returns, secrets in clear. */
export interface GitHubAppConversion {
  appId: number;
  slug: string;
  htmlUrl: string;
  clientId: string;
  ownerLogin?: string | undefined;
  privateKeyPem: string;
  webhookSecret: string;
  clientSecret: string;
}

/** Exchanges the code of the manifest flow (single use, one hour). */
export async function convertManifestCode(
  _input: GitHubEndpoints & { code: string; fetch?: typeof fetch | undefined }
): Promise<GitHubAppConversion> {
  return notImplemented();
}

/** Combined CI state of a commit from its check runs and its combined status (M3-H). */
export function combineCiStates(_input: {
  checkRuns: { status: string; conclusion: string | null }[];
  combinedStatus: { state: string; totalCount: number };
}): CiState {
  return notImplemented();
}

export interface GitHubProviderOptions {
  client: GitHubClient;
  /** The webhook secret comes from the App credentials. */
  credentials: () => Promise<GitAppCredentials | null>;
}

export function createGitHubProvider(_options: GitHubProviderOptions): GitProvider {
  return notImplemented();
}

export interface GitHubStatusReporterOptions {
  client: GitHubClient;
  store: ExternalDeploymentStore;
}

/** GitHub Deployments API (NTA-19): `started` creates the deployment, `updated` adds its statuses. */
export function createGitHubStatusReporter(_options: GitHubStatusReporterOptions): DeploymentStatusReporter {
  return notImplemented();
}
