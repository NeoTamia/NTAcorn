import {
  AcornError,
  err,
  issue,
  type CiState,
  type GitAppCredentials,
  type GitCloneCredential,
  type GitProvider,
  type RepositoryLink,
} from "@neotamia/ntacorn-contracts";
import { combineCiStates } from "./ci";
import { githubErrorStatus, type GitHubClient } from "./client";
import { normalizeWebhook, verifyWebhookSignature } from "./webhook";

// GitProvider of GitHub (spec M3 3): webhooks checked with the App webhook secret, clone tokens,
// the CI state of a commit and single files read through the REST API.

export interface GitHubProviderOptions {
  client: GitHubClient;
  /** The webhook secret comes from the App credentials. */
  credentials: () => Promise<GitAppCredentials | null>;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Check runs read per page, and the most pages read (1000 check runs on one commit). */
const CHECK_RUNS_PER_PAGE = 100;
const CHECK_RUN_PAGES = 10;
/** Permissions of a clone token: reading the code of one repository, nothing else. */
const CLONE_PERMISSIONS = { contents: "read", metadata: "read" } as const;

/** `/repos/{owner}/{repo}` with its segments encoded. */
export const repositoryPath = (link: Pick<RepositoryLink, "owner" | "repo">): string =>
  `/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}`;

function checkSha(sha: string): void {
  if (!SHA.test(sha)) throw new AcornError("VALIDATION_ERROR", "A commit SHA holds 40 or 64 lowercase hex characters");
}

/** Path relative to the repository root, its segments encoded; `..` and empty paths are refused. */
function contentPath(path: string): string {
  const segments = path.split("/").filter(segment => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.includes(".."))
    throw new AcornError("VALIDATION_ERROR", "A repository file path cannot be empty nor hold ..");
  return segments.map(encodeURIComponent).join("/");
}

const notAccessible = (link: RepositoryLink, status?: number) =>
  new AcornError(
    "REPOSITORY_NOT_ACCESSIBLE",
    `The GitHub App cannot reach ${link.owner}/${link.repo}`,
    status === undefined ? { repoId: link.repoId } : { repoId: link.repoId, status }
  );

/** Turns a 403 or 404 of an installation call into REPOSITORY_NOT_ACCESSIBLE for the link. */
function accessError(link: RepositoryLink, error: unknown): unknown {
  const status = githubErrorStatus(error);
  if (status === 401 || status === 403 || status === 404) return notAccessible(link, status);
  if (error instanceof AcornError && error.code === "REPOSITORY_NOT_ACCESSIBLE") return notAccessible(link);
  return error;
}

const installation = (link: RepositoryLink) => ({
  kind: "installation" as const,
  installationId: link.installationId,
});

interface CheckRunsPage {
  total_count?: number;
  check_runs?: { status?: unknown; conclusion?: unknown }[];
}

export function createGitHubProvider(options: GitHubProviderOptions): GitProvider {
  const { client } = options;

  async function checkRuns(
    link: RepositoryLink,
    sha: string
  ): Promise<{ status: string; conclusion: string | null }[]> {
    const runs: { status: string; conclusion: string | null }[] = [];
    for (let page = 1; page <= CHECK_RUN_PAGES; page += 1) {
      const { data } = await client.request<CheckRunsPage>({
        method: "GET",
        path: `${repositoryPath(link)}/commits/${sha}/check-runs`,
        auth: installation(link),
        // `filter=latest` (GitHub's default) keeps the last run of each name: a re-run replaces a failure.
        query: { filter: "latest", per_page: String(CHECK_RUNS_PER_PAGE), page: String(page) },
      });
      const list = data?.check_runs ?? [];
      for (const run of list)
        runs.push({
          status: typeof run.status === "string" ? run.status : "queued",
          conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
        });
      if (list.length < CHECK_RUNS_PER_PAGE || runs.length >= (data?.total_count ?? 0)) return runs;
    }
    // More runs than read: what was not read counts as still running rather than as passed.
    runs.push({ status: "queued", conclusion: null });
    return runs;
  }

  return {
    kind: "github",

    async verifyWebhook({ headers, body }) {
      const credentials = await options.credentials();
      if (!credentials)
        return err([issue("", "GIT_APP_NOT_CONFIGURED", "No GitHub App is configured to check the webhook")]);
      if (!verifyWebhookSignature(credentials.webhookSecret, body, headers.get("x-hub-signature-256")))
        return err([issue("", "WEBHOOK_SIGNATURE_INVALID", "The webhook signature does not match")]);
      const event = headers.get("x-github-event");
      const deliveryId = headers.get("x-github-delivery");
      if (!event) return err([issue("/headers/x-github-event", "VALIDATION_ERROR", "The webhook has no event name")]);
      if (!deliveryId)
        return err([issue("/headers/x-github-delivery", "VALIDATION_ERROR", "The webhook has no delivery id")]);
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return err([issue("", "VALIDATION_ERROR", "The webhook body is not JSON")]);
      }
      return normalizeWebhook({ event, deliveryId, payload });
    },

    async cloneCredential(link): Promise<GitCloneCredential> {
      try {
        // A token for this repository only, read-only: it travels to the fetcher or a remote agent.
        return await client.installationToken(link.installationId, {
          repositoryIds: [link.repoId],
          permissions: { ...CLONE_PERMISSIONS },
        });
      } catch (error) {
        throw accessError(link, error);
      }
    },

    async combinedCiState(link, sha): Promise<CiState> {
      checkSha(sha);
      try {
        const [runs, status] = await Promise.all([
          checkRuns(link, sha),
          client.request<{ state?: unknown; total_count?: unknown }>({
            method: "GET",
            path: `${repositoryPath(link)}/commits/${sha}/status`,
            auth: installation(link),
            query: { per_page: "1" },
          }),
        ]);
        return combineCiStates({
          checkRuns: runs,
          combinedStatus: {
            state: typeof status.data?.state === "string" ? status.data.state : "pending",
            totalCount: typeof status.data?.total_count === "number" ? status.data.total_count : 0,
          },
        });
      } catch (error) {
        throw accessError(link, error);
      }
    },

    async readFile(link, sha, path): Promise<string | null> {
      checkSha(sha);
      const filePath = contentPath(path);
      let data: { type?: unknown; encoding?: unknown; content?: unknown } | unknown[] | undefined;
      try {
        ({ data } = await client.request<typeof data>({
          method: "GET",
          path: `${repositoryPath(link)}/contents/${filePath}`,
          auth: installation(link),
          query: { ref: sha },
        }));
      } catch (error) {
        if (githubErrorStatus(error) !== 404) throw accessError(link, error);
        // GitHub answers 404 for a missing file and for a repository out of reach alike.
        try {
          await client.request({ method: "GET", path: repositoryPath(link), auth: installation(link) });
        } catch (probe) {
          throw accessError(link, probe);
        }
        return null;
      }
      // A directory lists its entries; a symlink or a submodule is not a file either.
      if (!data || Array.isArray(data) || data.type !== "file") return null;
      if (data.encoding !== "base64" || typeof data.content !== "string")
        throw new AcornError("UNSUPPORTED", `${path} is too large to read through the GitHub contents API`);
      return new TextDecoder().decode(Buffer.from(data.content, "base64"));
    },
  };
}
