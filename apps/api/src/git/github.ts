import {
  AcornError,
  type DeploymentStatusReporter,
  type ExternalDeploymentStore,
  type GitAppCredentials,
  type GitHubAppManifest,
  type GitProvider,
  type GitRepository,
  type GitSource,
  type RepositoryLink,
} from "@neotamia/ntacorn-contracts";
import type { GitCredentialPort } from "@neotamia/ntacorn-core";
import {
  buildAppManifest,
  convertManifestCode,
  createGitHubClient,
  createGitHubProvider,
  createGitHubStatusReporter,
  manifestCreationUrl,
  repositoryPath,
  type GitHubAppConversion,
  type GitHubClient,
} from "@neotamia/ntacorn-git-github";

// The GitHub side of the control plane (lot P behind the M3 ports): the provider of webhooks, clone
// tokens and CI states, the Deployments API reporter, and the App setup of the manifest flow. One
// REST client shares its installation token cache between them.

/** The manifest flow and the installation calls the ports do not cover. */
export interface GitAppSetup {
  /** Manifest of the App, its webhook and callback below `publicUrl` (spec M3 4). */
  manifest(input: { name: string; publicUrl: string }): GitHubAppManifest;
  /** Where the browser POSTs the manifest. */
  creationUrl(input: { organization?: string | undefined; state: string }): string;
  /** Exchanges the callback code for the App and its secrets, in clear. */
  convert(code: string): Promise<GitHubAppConversion>;
  /** Every repository the installation gives access to, to refresh its cache. */
  installationRepositories(installationId: number): Promise<GitRepository[]>;
  /** Drops the cached tokens of an installation that was removed or suspended. */
  forgetInstallation(installationId: number): void;
  /** The `clone_url` GitHub gives for the repository (https, or file:// on the fake GitHub). */
  cloneUrl(installationId: number, repository: { owner: string; repo: string }): Promise<string | undefined>;
}

export interface GitHubOptions {
  /** The App secrets, decrypted by the database (M3-C). Null: GIT_APP_NOT_CONFIGURED. */
  credentials: () => Promise<GitAppCredentials | null>;
  /** Where the reporter records the GitHub deployments (implemented by the database). */
  store: ExternalDeploymentStore;
  /** ACORN_GITHUB_API_URL. Default https://api.github.com. */
  apiUrl?: string | undefined;
  /** ACORN_GITHUB_WEB_URL. Default https://github.com. */
  webUrl?: string | undefined;
  /** Tests: the client's fetch and retry delay. */
  fetch?: typeof fetch | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface GitHubIntegration {
  provider: GitProvider;
  reporter: DeploymentStatusReporter;
  setup: GitAppSetup;
}

interface RepositoryPage {
  total_count?: number;
  repositories?: {
    id?: unknown;
    name?: unknown;
    full_name?: unknown;
    private?: unknown;
    default_branch?: unknown;
    owner?: { login?: unknown };
  }[];
}

const REPOSITORIES_PER_PAGE = 100;
/** 50 pages: 5000 repositories, well above what one installation of an instance reaches. */
const REPOSITORY_PAGES = 50;

function toRepository(entry: NonNullable<RepositoryPage["repositories"]>[number]): GitRepository | null {
  const owner = entry.owner?.login;
  if (typeof entry.id !== "number" || typeof entry.name !== "string" || typeof owner !== "string") return null;
  return {
    repoId: entry.id,
    owner,
    repo: entry.name,
    fullName: typeof entry.full_name === "string" ? entry.full_name : `${owner}/${entry.name}`,
    private: entry.private === true,
    ...(typeof entry.default_branch === "string" ? { defaultBranch: entry.default_branch } : {}),
  };
}

async function listInstallationRepositories(client: GitHubClient, installationId: number): Promise<GitRepository[]> {
  const repositories: GitRepository[] = [];
  for (let page = 1; page <= REPOSITORY_PAGES; page += 1) {
    const { data } = await client.request<RepositoryPage>({
      method: "GET",
      path: "/installation/repositories",
      auth: { kind: "installation", installationId },
      query: { per_page: String(REPOSITORIES_PER_PAGE), page: String(page) },
    });
    const list = data?.repositories ?? [];
    for (const entry of list) {
      const repository = toRepository(entry);
      if (repository) repositories.push(repository);
    }
    if (list.length < REPOSITORIES_PER_PAGE || repositories.length >= (data?.total_count ?? 0)) break;
  }
  return repositories;
}

export function createGitHubIntegration(options: GitHubOptions): GitHubIntegration {
  const endpoints = { apiUrl: options.apiUrl, webUrl: options.webUrl };
  const client = createGitHubClient({
    ...endpoints,
    credentials: options.credentials,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  return {
    provider: createGitHubProvider({ client, credentials: options.credentials }),
    reporter: createGitHubStatusReporter({ client, store: options.store }),
    setup: {
      manifest: input => buildAppManifest(input),
      creationUrl: input => manifestCreationUrl({ ...endpoints, ...input }),
      convert: code => convertManifestCode({ ...endpoints, code, ...(options.fetch ? { fetch: options.fetch } : {}) }),
      installationRepositories: installationId => listInstallationRepositories(client, installationId),
      forgetInstallation: installationId => client.forgetInstallation(installationId),
      async cloneUrl(installationId, repository) {
        const { data } = await client.request<{ clone_url?: unknown }>({
          method: "GET",
          path: repositoryPath(repository),
          auth: { kind: "installation", installationId },
        });
        return typeof data?.clone_url === "string" ? data.clone_url : undefined;
      },
    },
  };
}

/**
 * GitCredentialPort of the pipeline (spec M3 3): the installation token of the resource's repository
 * link, kept in memory for one deployment. A link that is gone is REPOSITORY_NOT_ACCESSIBLE.
 */
export function createGitCredentialPort(
  provider: Pick<GitProvider, "cloneCredential">,
  links: { findById(linkId: string): Promise<RepositoryLink | null> }
): GitCredentialPort {
  return {
    async forSource(source: GitSource) {
      const link = source.repositoryLinkId ? await links.findById(source.repositoryLinkId) : null;
      if (!link) throw new AcornError("REPOSITORY_NOT_ACCESSIBLE", "The repository link of the resource is gone");
      return provider.cloneCredential(link);
    },
  };
}
