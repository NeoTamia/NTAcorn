import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NormalizedGitEvent } from "@neotamia/ntacorn-contracts";
import { normalizeWebhook, verifyWebhookSignature } from "@/index";

// Fixtures: real deliveries recorded by octokit/webhooks, reduced and anonymized (see
// tests/fixtures/webhooks/README.md).

function fixture(name: string): { event: string; payload: Record<string, unknown> } {
  return JSON.parse(readFileSync(new URL(`../fixtures/webhooks/${name}.json`, import.meta.url), "utf8"));
}

function normalized(name: string): NormalizedGitEvent[] {
  const { event, payload } = fixture(name);
  const result = normalizeWebhook({ event, deliveryId: "delivery-1", payload });
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value;
}

const SECRET = "It's a Secret to Everybody";
const sign = (secret: string, body: string | Uint8Array) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const bytes = (text: string) => new TextEncoder().encode(text);

const repository = {
  repoId: 186853002,
  owner: "acme",
  repo: "sample-app",
  defaultBranch: "master",
  private: false,
};

describe("verifyWebhookSignature", () => {
  // Example of https://docs.github.com/webhooks/using-webhooks/validating-webhook-deliveries.
  test("accepts GitHub's documented example", () => {
    expect(
      verifyWebhookSignature(
        SECRET,
        bytes("Hello, World!"),
        "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
      )
    ).toBe(true);
  });

  test("checks the raw bytes, not a re-serialized body", () => {
    const body = bytes('{"zen":"Keep it logically awesome.",  "hook_id":1}');
    expect(verifyWebhookSignature(SECRET, body, sign(SECRET, body))).toBe(true);
    const reserialized = bytes(JSON.stringify(JSON.parse(new TextDecoder().decode(body))));
    expect(verifyWebhookSignature(SECRET, reserialized, sign(SECRET, body))).toBe(false);
  });

  test("accepts upper case hex", () => {
    const body = bytes("payload");
    expect(verifyWebhookSignature(SECRET, body, sign(SECRET, body).toUpperCase().replace("SHA256=", "sha256="))).toBe(
      true
    );
  });

  test.each([
    ["another secret", sign("another secret", "payload")],
    ["another body", sign(SECRET, "payload!")],
    ["the SHA-1 header", `sha1=${createHmac("sha1", SECRET).update("payload").digest("hex")}`],
    ["a truncated digest", sign(SECRET, "payload").slice(0, -2)],
    ["no prefix", sign(SECRET, "payload").slice("sha256=".length)],
    ["garbage", "sha256=not-hex"],
    ["an empty header", ""],
  ])("refuses %s", (_case, signature) => {
    expect(verifyWebhookSignature(SECRET, bytes("payload"), signature)).toBe(false);
  });

  test("refuses a missing signature and an empty secret", () => {
    expect(verifyWebhookSignature(SECRET, bytes("payload"), null)).toBe(false);
    expect(verifyWebhookSignature("", bytes("payload"), sign("", "payload"))).toBe(false);
  });
});

describe("normalizeWebhook on recorded payloads", () => {
  test("push of a new branch", () => {
    expect(normalized("push.branch-created")).toEqual([
      {
        type: "push",
        provider: "github",
        deliveryId: "delivery-1",
        installationId: 1,
        sender: "acme",
        repository,
        ref: "refs/heads/master",
        branch: "master",
        headSha: "6113728f27ae82c7b1a177c8d03f9e96e0adf246",
        deleted: false,
        at: "2019-05-15T15:19:25.000Z",
      },
    ]);
  });

  test("push of a deleted tag", () => {
    expect(normalized("push.tag-deleted")).toEqual([
      {
        type: "tag",
        provider: "github",
        deliveryId: "delivery-1",
        installationId: 1,
        sender: "acme",
        repository,
        ref: "refs/tags/simple-tag",
        tag: "simple-tag",
        headSha: "0000000000000000000000000000000000000000",
        deleted: true,
      },
    ]);
  });

  test("a push keeps its previous commit when it has one", () => {
    const { payload } = fixture("push.branch-created");
    const before = "b".repeat(40);
    const result = normalizeWebhook({ event: "push", deliveryId: "d", payload: { ...payload, before } });
    expect(result.ok && result.value[0]).toMatchObject({ type: "push", beforeSha: before });
  });

  test("a push to another kind of ref gives nothing", () => {
    const { payload } = fixture("push.branch-created");
    expect(normalizeWebhook({ event: "push", deliveryId: "d", payload: { ...payload, ref: "refs/notes/x" } })).toEqual({
      ok: true,
      value: [],
    });
  });

  test.each(["opened", "synchronize", "reopened"])("pull_request %s", action => {
    expect(normalized(`pull_request.${action}`)).toEqual([
      {
        type: "pull_request",
        provider: "github",
        deliveryId: "delivery-1",
        installationId: 1,
        sender: "acme",
        action: action as "opened",
        repository,
        number: 2,
        headSha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821",
        headRef: "changes",
        baseRef: "master",
        fork: false,
        title: "Update the README with new information.",
        htmlUrl: "https://github.com/acme/sample-app/pull/2",
      },
    ]);
  });

  test("pull_request closed says whether it was merged", () => {
    expect(normalized("pull_request.closed")).toEqual([
      expect.objectContaining({ type: "pull_request", action: "closed", merged: false, fork: false }),
    ]);
    const { payload } = fixture("pull_request.closed");
    const merged = {
      ...payload,
      pull_request: { ...(payload.pull_request as Record<string, unknown>), merged: true },
    };
    const result = normalizeWebhook({ event: "pull_request", deliveryId: "d", payload: merged });
    expect(result.ok && result.value[0]).toMatchObject({ merged: true });
  });

  test("a pull request from a fork is flagged (I34)", () => {
    expect(normalized("pull_request.opened-fork")).toEqual([
      expect.objectContaining({ action: "opened", fork: true, sender: "outsider", repository }),
    ]);
  });

  test("a pull request whose fork was deleted counts as a fork", () => {
    const { payload } = fixture("pull_request.opened");
    const pullRequest = payload.pull_request as { head: Record<string, unknown> };
    const orphan = { ...payload, pull_request: { ...pullRequest, head: { ...pullRequest.head, repo: null } } };
    const result = normalizeWebhook({ event: "pull_request", deliveryId: "d", payload: orphan });
    expect(result.ok && result.value[0]).toMatchObject({ fork: true });
  });

  test("other pull request actions give nothing", () => {
    expect(normalized("pull_request.labeled")).toEqual([]);
  });

  test("check_suite, check_run and status give ci", () => {
    const sha = "ec26c3e57ca3a959ca5aad62de7213c562f8c821";
    expect(normalized("check_suite.completed")).toEqual([
      {
        type: "ci",
        provider: "github",
        deliveryId: "delivery-1",
        sender: "acme",
        repository,
        sha,
        state: "success",
        source: "check_suite",
      },
    ]);
    expect(normalized("check_suite.requested")).toEqual([
      expect.objectContaining({
        installationId: 957387,
        sha: "f95f852bd8fca8fcc58a9a2d6c842781e32a215e",
        state: "pending",
        source: "check_suite",
      }),
    ]);
    expect(normalized("check_run.completed")).toEqual([
      {
        type: "ci",
        provider: "github",
        deliveryId: "delivery-1",
        sender: "acme",
        repository,
        sha,
        state: "success",
        source: "check_run",
        name: "acme-org-linter",
      },
    ]);
    expect(normalized("check_run.created")).toEqual([
      expect.objectContaining({ state: "pending", source: "check_run", name: "acme-org-linter" }),
    ]);
    expect(normalized("status.success")).toEqual([
      {
        type: "ci",
        provider: "github",
        deliveryId: "delivery-1",
        installationId: 1,
        sender: "acme",
        repository,
        sha: "6113728f27ae82c7b1a177c8d03f9e96e0adf246",
        state: "success",
        source: "status",
        name: "default",
      },
    ]);
  });

  test.each([
    ["failure", "failure"],
    ["cancelled", "failure"],
    ["timed_out", "failure"],
    ["action_required", "failure"],
    ["neutral", "success"],
    ["skipped", "success"],
  ])("a completed check run concluding %s is %s", (conclusion, state) => {
    const { payload } = fixture("check_run.completed");
    const checkRun = { ...(payload.check_run as Record<string, unknown>), conclusion };
    const result = normalizeWebhook({
      event: "check_run",
      deliveryId: "d",
      payload: { ...payload, check_run: checkRun },
    });
    expect(result.ok && result.value[0]).toMatchObject({ state });
  });

  test.each([
    ["pending", "pending"],
    ["failure", "failure"],
    ["error", "failure"],
  ])("a %s status is %s", (status, state) => {
    const { payload } = fixture("status.success");
    const result = normalizeWebhook({ event: "status", deliveryId: "d", payload: { ...payload, state: status } });
    expect(result.ok && result.value[0]).toMatchObject({ state });
  });

  test("installation created lists its repositories", () => {
    expect(normalized("installation.created")).toEqual([
      {
        type: "installation",
        provider: "github",
        deliveryId: "delivery-1",
        sender: "acme",
        action: "created",
        installationId: 957387,
        account: { login: "acme", type: "User" },
        repositoriesAdded: [
          { repoId: 186853002, owner: "acme", repo: "sample-app", fullName: "acme/sample-app", private: false },
        ],
      },
    ]);
  });

  test("installation deleted and suspend", () => {
    expect(normalized("installation.deleted")).toEqual([
      expect.objectContaining({ action: "deleted", installationId: 2, account: { login: "acme-admin", type: "User" } }),
    ]);
    expect(normalized("installation.deleted")[0]).not.toHaveProperty("repositoriesAdded");
    expect(normalized("installation.suspend")).toEqual([
      expect.objectContaining({ action: "suspend", installationId: 16598467 }),
    ]);
  });

  test("installation_repositories added and removed", () => {
    expect(normalized("installation_repositories.added")).toEqual([
      expect.objectContaining({
        type: "installation",
        action: "repositories_added",
        installationId: 957387,
        repositoriesAdded: [
          { repoId: 186853007, owner: "acme", repo: "worker-app", fullName: "acme/worker-app", private: false },
        ],
      }),
    ]);
    expect(normalized("installation_repositories.removed")).toEqual([
      expect.objectContaining({
        action: "repositories_removed",
        installationId: 2,
        repositoriesRemoved: [{ repoId: 1296269, fullName: "acme-admin/sample-app" }],
      }),
    ]);
  });

  test("ping and events NTAcorn does not handle give nothing", () => {
    expect(normalized("ping")).toEqual([]);
    expect(normalizeWebhook({ event: "issues", deliveryId: "d", payload: { action: "opened" } })).toEqual({
      ok: true,
      value: [],
    });
    expect(normalizeWebhook({ event: "installation", deliveryId: "d", payload: { action: "unknown" } })).toEqual({
      ok: true,
      value: [],
    });
  });
});

describe("normalizeWebhook on malformed payloads", () => {
  test("names the missing field", () => {
    const { payload } = fixture("pull_request.opened");
    const pullRequest = payload.pull_request as { head: Record<string, unknown> };
    const broken = { ...payload, pull_request: { ...pullRequest, head: { ...pullRequest.head, sha: 42 } } };
    expect(normalizeWebhook({ event: "pull_request", deliveryId: "d", payload: broken })).toEqual({
      ok: false,
      error: [{ path: "/pull_request/head/sha", code: "VALIDATION_ERROR", message: "Expected a string" }],
    });
  });

  test("checks the contract schema (commit SHA format)", () => {
    const { payload } = fixture("status.success");
    const result = normalizeWebhook({ event: "status", deliveryId: "d", payload: { ...payload, sha: "main" } });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.every(found => found.code === "VALIDATION_ERROR")).toBe(true);
  });

  test("refuses a payload that is not an object and a missing delivery id", () => {
    expect(normalizeWebhook({ event: "push", deliveryId: "d", payload: [] }).ok).toBe(false);
    expect(
      normalizeWebhook({ event: "push", deliveryId: "", payload: fixture("push.branch-created").payload }).ok
    ).toBe(false);
  });
});
