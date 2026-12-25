// Public API of @neotamia/ntacorn-git-github (lot P, NTA-14, NTA-19): the GitHub App of the instance.
// No dependency (M3-B): the App JWT is RS256 through WebCrypto, webhook signatures HMAC SHA-256 with
// node:crypto, the REST API plain fetch with retries. Nothing here logs: errors are AcornError with
// a stable code and a message free of tokens, keys, secrets and response bodies.

export { combineCiStates, checkRunState } from "./ci";
export {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_MEDIA_TYPE,
  GITHUB_WEB_URL,
  INSTALLATION_TOKEN_REFRESH_MS,
  createGitHubClient,
  githubErrorStatus,
  retryDelay,
  type GitHubAuth,
  type GitHubClient,
  type GitHubClientOptions,
  type GitHubEndpoints,
  type GitHubRequest,
  type GitHubResponse,
  type InstallationTokenScope,
} from "./client";
export { APP_JWT_BACKDATE_SECONDS, APP_JWT_LIFETIME_SECONDS, createAppJwt } from "./jwt";
export {
  MANIFEST_CALLBACK_PATH,
  WEBHOOK_PATH,
  buildAppManifest,
  convertManifestCode,
  manifestCreationUrl,
  type AppManifestInput,
  type GitHubAppConversion,
} from "./manifest";
export { createGitHubProvider, repositoryPath, type GitHubProviderOptions } from "./provider";
export { createGitHubStatusReporter, type GitHubStatusReporterOptions } from "./reporter";
export { commitStatusState, normalizeWebhook, verifyWebhookSignature } from "./webhook";
