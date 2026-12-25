import { createHmac, timingSafeEqual } from "node:crypto";
import {
  NormalizedGitEventSchema,
  err,
  issue,
  ok,
  pointer,
  schemaIssues,
  type CiState,
  type GitEventRepository,
  type GitRepository,
  type InstallationAction,
  type Issue,
  type NormalizedGitEvent,
  type PullRequestAction,
  type Result,
} from "@neotamia/ntacorn-contracts";
import { checkRunState } from "./ci";

// Webhooks (I31): the HMAC of the raw bytes, then the GitHub payload reduced to NormalizedGitEvent
// (https://docs.github.com/webhooks/webhook-events-and-payloads). Only the fields NTAcorn reads are
// checked; anything else in the payload is ignored, so GitHub may add fields freely.

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;

/** `X-Hub-Signature-256` (`sha256=<hex>`) of the raw body, compared in constant time (I31). */
export function verifyWebhookSignature(secret: string, body: Uint8Array, signature: string | null): boolean {
  if (!secret || !signature) return false;
  const received = SIGNATURE.exec(signature.trim())?.[1];
  if (!received) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  // Both are 32 bytes once the format is checked, so timingSafeEqual cannot throw on the length.
  return timingSafeEqual(expected, Buffer.from(received, "hex"));
}

/** A payload field that is missing or has the wrong type: becomes one VALIDATION_ERROR issue. */
class PayloadError extends Error {
  constructor(
    readonly path: string,
    message: string
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Typed reads of a payload, each failure naming its JSON pointer. */
class Reader {
  constructor(
    readonly value: Json,
    readonly path: string[] = []
  ) {}

  private at(key: string): string {
    return pointer(...this.path, key);
  }

  object(key: string): Reader {
    const value = this.value[key];
    if (!isObject(value)) throw new PayloadError(this.at(key), "Expected an object");
    return new Reader(value, [...this.path, key]);
  }

  optionalObject(key: string): Reader | undefined {
    const value = this.value[key];
    return isObject(value) ? new Reader(value, [...this.path, key]) : undefined;
  }

  string(key: string): string {
    const value = this.value[key];
    if (typeof value !== "string" || value.length === 0) throw new PayloadError(this.at(key), "Expected a string");
    return value;
  }

  optionalString(key: string): string | undefined {
    const value = this.value[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  id(key: string): number {
    const value = this.value[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      throw new PayloadError(this.at(key), "Expected a positive integer");
    return value;
  }

  boolean(key: string): boolean | undefined {
    const value = this.value[key];
    return typeof value === "boolean" ? value : undefined;
  }

  array(key: string): Reader[] {
    const value = this.value[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new PayloadError(this.at(key), "Expected an array");
    return value.map((item, index) => {
      if (!isObject(item)) throw new PayloadError(pointer(...this.path, key, index), "Expected an object");
      return new Reader(item, [...this.path, key, String(index)]);
    });
  }
}

const ZERO_SHA = /^0+$/;

function eventRepository(payload: Reader): GitEventRepository {
  const repository = payload.object("repository");
  const owner = repository.object("owner");
  const defaultBranch = repository.optionalString("default_branch");
  const privateRepository = repository.boolean("private");
  return {
    repoId: repository.id("id"),
    // Push payloads carry both `name` and `login` on the owner; `login` is the one to keep.
    owner: owner.string("login"),
    repo: repository.string("name"),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(privateRepository === undefined ? {} : { private: privateRepository }),
  };
}

function base(payload: Reader, deliveryId: string) {
  const installation = payload.optionalObject("installation");
  const sender = payload.optionalObject("sender")?.optionalString("login");
  return {
    provider: "github" as const,
    deliveryId,
    ...(installation ? { installationId: installation.id("id") } : {}),
    ...(sender ? { sender } : {}),
  };
}

const isoTime = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
};

function normalizePush(payload: Reader, deliveryId: string): NormalizedGitEvent[] {
  const ref = payload.string("ref");
  const after = payload.string("after");
  const before = payload.optionalString("before");
  const deleted = payload.boolean("deleted") ?? ZERO_SHA.test(after);
  const at = isoTime(payload.optionalObject("head_commit")?.optionalString("timestamp"));
  const common = {
    ...base(payload, deliveryId),
    repository: eventRepository(payload),
    ref,
    headSha: after,
    deleted,
    ...(at ? { at } : {}),
  };
  if (ref.startsWith("refs/heads/"))
    return [
      {
        type: "push",
        ...common,
        branch: ref.slice("refs/heads/".length),
        // The zero SHA of a created branch says "no previous commit": left out.
        ...(before && !ZERO_SHA.test(before) ? { beforeSha: before } : {}),
      },
    ];
  if (ref.startsWith("refs/tags/")) return [{ type: "tag", ...common, tag: ref.slice("refs/tags/".length) }];
  return [];
}

const PULL_REQUEST_ACTIONS: ReadonlySet<string> = new Set(["opened", "synchronize", "reopened", "closed"]);

function normalizePullRequest(payload: Reader, deliveryId: string): NormalizedGitEvent[] {
  const action = payload.string("action");
  if (!PULL_REQUEST_ACTIONS.has(action)) return [];
  const pullRequest = payload.object("pull_request");
  const head = pullRequest.object("head");
  const baseBranch = pullRequest.object("base");
  const repository = eventRepository(payload);
  // A deleted fork leaves `head.repo` null: treated as a fork, so it never deploys unattended (I34).
  const headRepo = head.optionalObject("repo");
  const fork = !headRepo || headRepo.id("id") !== repository.repoId;
  const title = pullRequest.optionalString("title");
  const htmlUrl = pullRequest.optionalString("html_url");
  const merged = pullRequest.boolean("merged");
  return [
    {
      type: "pull_request",
      ...base(payload, deliveryId),
      action: action as PullRequestAction,
      repository,
      number: pullRequest.id("number"),
      headSha: head.string("sha"),
      headRef: head.string("ref"),
      baseRef: baseBranch.string("ref"),
      fork,
      ...(action === "closed" ? { merged: merged ?? false } : {}),
      ...(title ? { title: title.slice(0, 1024) } : {}),
      ...(htmlUrl ? { htmlUrl } : {}),
    },
  ];
}

/** `pending`, `success`, `failure`, `error` of a commit status. */
export function commitStatusState(state: string): CiState {
  if (state === "success") return "success";
  if (state === "failure" || state === "error") return "failure";
  return "pending";
}

function normalizeCi(event: string, payload: Reader, deliveryId: string): NormalizedGitEvent[] {
  const common = { type: "ci" as const, ...base(payload, deliveryId), repository: eventRepository(payload) };
  if (event === "status") {
    const context = payload.optionalString("context");
    return [
      {
        ...common,
        sha: payload.string("sha"),
        state: commitStatusState(payload.string("state")),
        source: "status",
        ...(context ? { name: context.slice(0, 255) } : {}),
      },
    ];
  }
  const key = event === "check_suite" ? "check_suite" : "check_run";
  const check = payload.object(key);
  const name =
    event === "check_run" ? check.optionalString("name") : check.optionalObject("app")?.optionalString("slug");
  const conclusion = check.optionalString("conclusion") ?? null;
  return [
    {
      ...common,
      sha: check.string("head_sha"),
      state: checkRunState({ status: check.optionalString("status") ?? "queued", conclusion }),
      source: key,
      ...(name ? { name: name.slice(0, 255) } : {}),
    },
  ];
}

const INSTALLATION_ACTIONS: ReadonlySet<string> = new Set([
  "created",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted",
]);

/** The short repository form of installation payloads (`id`, `name`, `full_name`, `private`). */
function installationRepository(repository: Reader): GitRepository {
  const fullName = repository.string("full_name");
  const [owner = ""] = fullName.split("/");
  return {
    repoId: repository.id("id"),
    owner,
    repo: repository.string("name"),
    fullName,
    private: repository.boolean("private") ?? true,
  };
}

function normalizeInstallation(event: string, payload: Reader, deliveryId: string): NormalizedGitEvent[] {
  const rawAction = payload.string("action");
  let action: InstallationAction;
  if (event === "installation") {
    if (!INSTALLATION_ACTIONS.has(rawAction)) return [];
    action = rawAction as InstallationAction;
  } else if (rawAction === "added") action = "repositories_added";
  else if (rawAction === "removed") action = "repositories_removed";
  else return [];
  const installation = payload.object("installation");
  const account = installation.object("account");
  const added =
    action === "created"
      ? payload.array("repositories")
      : action === "repositories_added"
        ? payload.array("repositories_added")
        : undefined;
  const removed = action === "repositories_removed" ? payload.array("repositories_removed") : undefined;
  const sender = payload.optionalObject("sender")?.optionalString("login");
  return [
    {
      type: "installation",
      provider: "github",
      deliveryId,
      ...(sender ? { sender } : {}),
      action,
      installationId: installation.id("id"),
      account: { login: account.string("login"), type: account.string("type") as "User" | "Organization" },
      ...(added ? { repositoriesAdded: added.map(installationRepository) } : {}),
      ...(removed
        ? {
            repositoriesRemoved: removed.map(repository => ({
              repoId: repository.id("id"),
              fullName: repository.string("full_name"),
            })),
          }
        : {}),
    },
  ];
}

/**
 * GitHub payload to NormalizedGitEvent: `push` gives `push` or `tag`, `pull_request` keeps opened,
 * synchronize, reopened and closed, `check_suite`, `check_run` and `status` give `ci`,
 * `installation` and `installation_repositories` give `installation`. `ping`, other events and
 * other actions give an empty list. A handled event whose payload lacks a field NTAcorn reads is a
 * VALIDATION_ERROR naming that field.
 */
export function normalizeWebhook(input: {
  event: string;
  deliveryId: string;
  payload: unknown;
}): Result<NormalizedGitEvent[], Issue[]> {
  const { event, deliveryId } = input;
  if (!deliveryId) return err([issue("", "VALIDATION_ERROR", "The webhook has no delivery id")]);
  if (!isObject(input.payload)) return err([issue("", "VALIDATION_ERROR", "The webhook payload is not an object")]);
  const payload = new Reader(input.payload);
  let events: NormalizedGitEvent[];
  try {
    switch (event) {
      case "push":
        events = normalizePush(payload, deliveryId);
        break;
      case "pull_request":
        events = normalizePullRequest(payload, deliveryId);
        break;
      case "check_suite":
      case "check_run":
      case "status":
        events = normalizeCi(event, payload, deliveryId);
        break;
      case "installation":
      case "installation_repositories":
        events = normalizeInstallation(event, payload, deliveryId);
        break;
      default:
        return ok([]);
    }
  } catch (error) {
    if (error instanceof PayloadError) return err([issue(error.path, "VALIDATION_ERROR", error.message)]);
    throw error;
  }
  // The contract schema has the last word (SHA format, lengths, account type).
  const issues = events.flatMap(normalized => schemaIssues(NormalizedGitEventSchema, normalized));
  return issues.length > 0 ? err(issues) : ok(events);
}
