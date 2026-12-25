import type { FakeInstallation } from "./index";

// Webhook payloads of the fake GitHub, with the fields NTAcorn reads in GitHub's shape
// (https://docs.github.com/webhooks/webhook-events-and-payloads). Real recorded payloads, as
// fixtures of lot P, stay the reference for the normalization tests.

const ZERO_SHA = "0".repeat(40);

type Json = Record<string, unknown>;

export interface PayloadContext {
  origin: () => string;
  repository: (fullName: string) => Json;
  account: (login: string) => Json;
  installationFor: (fullName: string) => number | undefined;
  installation: (installation: FakeInstallation) => Json;
  repositoriesOf: (installation: FakeInstallation) => Json[];
}

export interface FakeGitHubPayloads {
  /** `push` of a branch or tag. `after` = ZERO_SHA when `deleted`. */
  push(
    fullName: string,
    input: { ref: string; after: string; before?: string; deleted?: boolean; sender?: string }
  ): Json;
  pullRequest(
    fullName: string,
    input: {
      action: string;
      number: number;
      headSha: string;
      headRef: string;
      baseRef?: string;
      /** The head lives in `<forkOwner>/<repo>` (I34). */
      forkOwner?: string;
      merged?: boolean;
      title?: string;
      sender?: string;
    }
  ): Json;
  checkSuite(
    fullName: string,
    input: { sha: string; action?: string; status?: string; conclusion?: string | null; branch?: string }
  ): Json;
  checkRun(
    fullName: string,
    input: { sha: string; name: string; action?: string; status?: string; conclusion?: string | null }
  ): Json;
  status(fullName: string, input: { sha: string; state: string; context: string; targetUrl?: string }): Json;
  installation(installation: FakeInstallation, action: string): Json;
  installationRepositories(
    installation: FakeInstallation,
    action: "added" | "removed",
    repositories: { added?: string[]; removed?: string[] }
  ): Json;
}

/** The short repository form of installation payloads. */
const small = (repository: Json) => ({
  id: repository.id,
  node_id: repository.node_id,
  name: repository.name,
  full_name: repository.full_name,
  private: repository.private,
});

export function createPayloads(context: PayloadContext): FakeGitHubPayloads {
  const installationRef = (fullName: string) => {
    const installationId = context.installationFor(fullName);
    return installationId ? { installation: { id: installationId, node_id: `I_${installationId}` } } : {};
  };
  const sender = (login = "octocat") => ({ sender: context.account(login) });

  return {
    push(fullName, input) {
      const repository = context.repository(fullName);
      const deleted = input.deleted ?? input.after === ZERO_SHA;
      return {
        ref: input.ref,
        before: input.before ?? ZERO_SHA,
        after: deleted ? ZERO_SHA : input.after,
        created: (input.before ?? ZERO_SHA) === ZERO_SHA && !deleted,
        deleted,
        forced: false,
        base_ref: null,
        compare: `${context.origin()}/${fullName}/compare`,
        commits: deleted ? [] : [{ id: input.after, message: "Update", distinct: true }],
        head_commit: deleted ? null : { id: input.after, message: "Update", timestamp: new Date().toISOString() },
        repository,
        pusher: { name: input.sender ?? "octocat" },
        ...sender(input.sender),
        ...installationRef(fullName),
      };
    },
    pullRequest(fullName, input) {
      const repository = context.repository(fullName);
      const owner = repository.owner as Json;
      const head = input.forkOwner
        ? {
            ...repository,
            id: Number(repository.id) + 1_000_000,
            full_name: `${input.forkOwner}/${String(repository.name)}`,
            owner: context.account(input.forkOwner),
            fork: true,
          }
        : repository;
      const number = input.number;
      return {
        action: input.action,
        number,
        pull_request: {
          id: number + 500_000,
          number,
          state: input.action === "closed" ? "closed" : "open",
          title: input.title ?? `Pull request ${number}`,
          html_url: `${context.origin()}/${fullName}/pull/${number}`,
          merged: input.merged ?? false,
          user: context.account(input.sender ?? "octocat"),
          head: {
            label: `${String((head.owner as Json).login)}:${input.headRef}`,
            ref: input.headRef,
            sha: input.headSha,
            repo: head,
          },
          base: {
            label: `${String(owner.login)}:${input.baseRef ?? "main"}`,
            ref: input.baseRef ?? "main",
            repo: repository,
          },
        },
        repository,
        ...sender(input.sender),
        ...installationRef(fullName),
      };
    },
    checkSuite(fullName, input) {
      const status = input.status ?? "completed";
      return {
        action: input.action ?? (status === "completed" ? "completed" : "requested"),
        check_suite: {
          id: Math.floor(Math.random() * 1e9),
          head_sha: input.sha,
          head_branch: input.branch ?? null,
          status,
          conclusion: status === "completed" ? (input.conclusion ?? "success") : null,
          app: { slug: "ci" },
        },
        repository: context.repository(fullName),
        ...sender(),
        ...installationRef(fullName),
      };
    },
    checkRun(fullName, input) {
      const status = input.status ?? "completed";
      return {
        action: input.action ?? (status === "completed" ? "completed" : "created"),
        check_run: {
          id: Math.floor(Math.random() * 1e9),
          name: input.name,
          head_sha: input.sha,
          status,
          conclusion: status === "completed" ? (input.conclusion ?? "success") : null,
          check_suite: { head_sha: input.sha },
          app: { slug: "ci" },
        },
        repository: context.repository(fullName),
        ...sender(),
        ...installationRef(fullName),
      };
    },
    status(fullName, input) {
      return {
        id: Math.floor(Math.random() * 1e9),
        sha: input.sha,
        name: fullName,
        state: input.state,
        context: input.context,
        description: null,
        target_url: input.targetUrl ?? null,
        branches: [],
        commit: { sha: input.sha },
        repository: context.repository(fullName),
        ...sender(),
        ...installationRef(fullName),
      };
    },
    installation(installation, action) {
      return {
        action,
        installation: context.installation(installation),
        repositories: context.repositoriesOf(installation).map(small),
        ...sender(),
      };
    },
    installationRepositories(installation, action, repositories) {
      return {
        action,
        installation: context.installation(installation),
        repository_selection: "selected",
        repositories_added: (repositories.added ?? []).map(fullName => small(context.repository(fullName))),
        repositories_removed: (repositories.removed ?? []).map(fullName => small(context.repository(fullName))),
        ...sender(),
      };
    },
  };
}
