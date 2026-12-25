import { createHmac, timingSafeEqual } from "node:crypto";
import {
  AcornError,
  NormalizedGitEventSchema,
  err,
  issue,
  ok,
  schemaIssues,
  type CiState,
  type DeploymentStatusReporter,
  type GitCloneCredential,
  type GitProvider,
  type GitWebhookRequest,
  type NormalizedGitEvent,
  type RepositoryLink,
  type ReportedDeploymentState,
} from "@neotamia/ntacorn-contracts";
import { Type } from "typebox";
import { Value } from "typebox/value";

// In-memory fakes of the M3 ports (GitProvider, DeploymentStatusReporter), for the trigger engine
// and the reporter subscriber of lot Q. The fake GitHub server of `./github` covers lot P.

export const FAKE_WEBHOOK_SECRET = "fake-webhook-secret";

/** `X-Hub-Signature-256` of a body: `sha256=` and the hex HMAC SHA-256, as GitHub signs it. */
export function signWebhookBody(secret: string, body: Uint8Array | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function sameSignature(expected: string, received: string | null): boolean {
  if (!received) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

const EventsSchema = Type.Array(NormalizedGitEventSchema);

export interface FakeGitProvider extends GitProvider {
  readonly secret: string;
  /** CI state by commit SHA. A commit without an entry is `success` (a repository without CI). */
  ciStates: Map<string, CiState>;
  /** Files by `<repoId>@<sha>:<path>`; see setFile. */
  files: Map<string, string>;
  /** Repositories (by GitHub id) the App lost access to: REPOSITORY_NOT_ACCESSIBLE. */
  inaccessible: Set<number>;
  /** Links a clone credential was issued for, in order. */
  credentialsIssued: RepositoryLink[];
  /** combinedCiState calls, in order. */
  ciQueries: { repoId: number; sha: string }[];
  setFile(repoId: number, sha: string, path: string, content: string): void;
  /**
   * A webhook request whose body is the normalized events themselves, signed with the fake secret
   * (or `signature`): verifyWebhook hands them back once the signature checks.
   */
  request(events: NormalizedGitEvent[], options?: { signature?: string | undefined }): GitWebhookRequest;
}

const fileKey = (repoId: number, sha: string, path: string) => `${repoId}@${sha}:${path.replace(/^\/+/, "")}`;

export function createFakeGitProvider(options: { secret?: string | undefined } = {}): FakeGitProvider {
  const secret = options.secret ?? FAKE_WEBHOOK_SECRET;
  const ensureAccess = (link: RepositoryLink) => {
    if (provider.inaccessible.has(link.repoId))
      throw new AcornError("REPOSITORY_NOT_ACCESSIBLE", `The App cannot reach ${link.owner}/${link.repo}`);
  };

  const provider: FakeGitProvider = {
    kind: "github",
    secret,
    ciStates: new Map(),
    files: new Map(),
    inaccessible: new Set(),
    credentialsIssued: [],
    ciQueries: [],
    setFile(repoId, sha, path, content) {
      provider.files.set(fileKey(repoId, sha, path), content);
    },
    request(events, requestOptions = {}) {
      const body = new TextEncoder().encode(JSON.stringify(events));
      const headers = new Headers({
        "content-type": "application/json",
        "x-github-event": events[0]?.type ?? "ping",
        "x-github-delivery": events[0]?.deliveryId ?? crypto.randomUUID(),
        "x-hub-signature-256": requestOptions.signature ?? signWebhookBody(secret, body),
      });
      return { headers, body };
    },
    async verifyWebhook({ headers, body }) {
      if (!sameSignature(signWebhookBody(secret, body), headers.get("x-hub-signature-256")))
        return err([issue("", "WEBHOOK_SIGNATURE_INVALID", "The webhook signature does not match")]);
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return err([issue("", "VALIDATION_ERROR", "The webhook body is not JSON")]);
      }
      if (!Value.Check(EventsSchema, payload)) return err(schemaIssues(EventsSchema, payload));
      return ok(payload);
    },
    async cloneCredential(link): Promise<GitCloneCredential> {
      ensureAccess(link);
      provider.credentialsIssued.push(link);
      return {
        username: "x-access-token",
        token: `ghs_fake_${link.installationId}_${provider.credentialsIssued.length}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      };
    },
    async combinedCiState(link, sha) {
      ensureAccess(link);
      provider.ciQueries.push({ repoId: link.repoId, sha });
      return provider.ciStates.get(sha) ?? "success";
    },
    async readFile(link, sha, path) {
      ensureAccess(link);
      return provider.files.get(fileKey(link.repoId, sha, path)) ?? null;
    },
  };
  return provider;
}

export interface ReportedStart {
  deploymentId: string;
  environmentName: string;
  transient: boolean;
}

export interface ReportedUpdate {
  deploymentId: string;
  state: ReportedDeploymentState;
  environmentUrl?: string | undefined;
  logUrl?: string | undefined;
}

export interface FakeStatusReporter extends DeploymentStatusReporter {
  starts: ReportedStart[];
  updates: ReportedUpdate[];
  /** When set, every call records then throws it: subscribers must not fail a deployment. */
  failWith: Error | undefined;
  /** `started` then the states reported for the deployment, in order. */
  states(deploymentId: string): string[];
}

export function createFakeStatusReporter(): FakeStatusReporter {
  const reporter: FakeStatusReporter = {
    starts: [],
    updates: [],
    failWith: undefined,
    async started(input) {
      reporter.starts.push({
        deploymentId: input.deployment.id,
        environmentName: input.environmentName,
        transient: input.transient,
      });
      if (reporter.failWith) throw reporter.failWith;
    },
    async updated(input) {
      reporter.updates.push({ ...input });
      if (reporter.failWith) throw reporter.failWith;
    },
    states(deploymentId) {
      return [
        ...reporter.starts.filter(entry => entry.deploymentId === deploymentId).map(() => "started"),
        ...reporter.updates.filter(entry => entry.deploymentId === deploymentId).map(entry => entry.state),
      ];
    },
  };
  return reporter;
}
