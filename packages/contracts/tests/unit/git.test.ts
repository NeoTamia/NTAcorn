import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { API_TIMESTAMP_KEYS, VariableSchema, VariablesQuerySchema } from "@/api";
import { GitSourceSchema, parseWith } from "@/common";
import { DeploymentTriggerSchema } from "@/domain";
import { ERROR_DETAILS } from "@/errors";
import {
  CreateDeployTriggerSchema,
  DeployTriggerSchema,
  GITHUB_APP_EVENTS,
  GITHUB_APP_PERMISSIONS,
  GitAppSchema,
  GitInstallationParamsSchema,
  GitInstallationSchema,
  NormalizedGitEventSchema,
  PendingTriggerSchema,
  PreviewPolicySchema,
  PreviewSchema,
  PutPreviewPolicySchema,
  PutRepositoryLinkSchema,
  RepositoryLinkSchema,
  matchTriggerPattern,
  previewEnvironmentName,
  previewEnvironmentSlug,
  shortRefName,
  validateTriggerPattern,
} from "@/git";

const ID = "0194f5a0-0000-7000-8000-000000000001";
const OTHER_ID = "0194f5a0-0000-7000-8000-000000000002";
const AT = "2026-12-25T10:00:00.000Z";
const SHA = "a".repeat(40);
const repository = { repoId: 4242, owner: "neotamia", repo: "sample-app" };

describe("entities", () => {
  test("the App view never carries a secret", () => {
    const app = {
      id: ID,
      provider: "github",
      appId: 12,
      slug: "ntacorn-test",
      htmlUrl: "https://github.com/apps/ntacorn-test",
      clientId: "Iv1.abc",
      createdAt: AT,
      updatedAt: AT,
    };
    expect(Value.Check(GitAppSchema, app)).toBe(true);
    for (const secret of ["privateKey", "webhookSecret", "clientSecret"])
      expect(Value.Check(GitAppSchema, { ...app, [secret]: "x" })).toBe(false);
  });

  test("an installation decodes its timestamps and caches its repositories", () => {
    const installation = Value.Decode(GitInstallationSchema, {
      id: ID,
      gitAppId: OTHER_ID,
      installationId: 77,
      accountLogin: "neotamia",
      accountType: "Organization",
      suspendedAt: AT,
      repositories: [{ ...repository, fullName: "neotamia/sample-app", private: true, defaultBranch: "main" }],
      createdAt: AT,
      updatedAt: AT,
    });
    expect(installation.suspendedAt).toBeInstanceOf(Date);
    expect(API_TIMESTAMP_KEYS).toContain("suspendedAt");
  });

  test("a repository link names the GitHub installation and repository ids", () => {
    const link = { id: ID, resourceId: OTHER_ID, installationId: 77, ...repository, defaultBranch: "main" };
    expect(Value.Check(RepositoryLinkSchema, { ...link, createdAt: AT, updatedAt: AT })).toBe(true);
    expect(Value.Check(RepositoryLinkSchema, { ...link, repo: "a/b", createdAt: AT, updatedAt: AT })).toBe(false);
    expect(Value.Check(PutRepositoryLinkSchema, { owner: "neotamia", repo: "sample-app", path: "apps/api" })).toBe(
      true
    );
  });

  test("a trigger is created with the CI gate on by default", () => {
    const parsed = parseWith(CreateDeployTriggerSchema, undefined, { kind: "branch", pattern: "main" });
    expect(parsed).toEqual({
      ok: true,
      value: { kind: "branch", pattern: "main", requireCiPass: true, enabled: true },
    });
    expect(
      Value.Check(DeployTriggerSchema, {
        id: ID,
        resourceId: OTHER_ID,
        kind: "tag",
        pattern: "v*",
        environmentId: OTHER_ID,
        requireCiPass: false,
        enabled: true,
        createdAt: AT,
        updatedAt: AT,
      })
    ).toBe(true);
  });

  test("a pending trigger waits for the CI or an approval on an exact SHA", () => {
    const pending = {
      id: ID,
      resourceId: OTHER_ID,
      prNumber: 12,
      commitSha: SHA,
      ref: "refs/pull/12/head",
      reason: "pull_request",
      waitingFor: "approval",
      createdAt: AT,
      expiresAt: AT,
    };
    expect(Value.Check(PendingTriggerSchema, pending)).toBe(true);
    expect(Value.Check(PendingTriggerSchema, { ...pending, commitSha: "abc1234" })).toBe(false);
    expect(Value.Check(PendingTriggerSchema, { ...pending, commitSha: "b".repeat(64) })).toBe(true);
  });

  test("a preview policy returns its basic auth user, never the password", () => {
    const policy = {
      projectId: ID,
      enabled: true,
      ttl: "168h",
      basicAuth: { user: "preview" },
      requireCiPass: true,
      maxConcurrent: 10,
    };
    expect(Value.Check(PreviewPolicySchema, policy)).toBe(true);
    expect(Value.Check(PreviewPolicySchema, { ...policy, basicAuth: { user: "preview", password: "x" } })).toBe(false);
    expect(Value.Check(PutPreviewPolicySchema, { enabled: true, basicAuth: { user: "preview" } })).toBe(true);
    expect(Value.Check(PutPreviewPolicySchema, { enabled: true, basicAuth: null })).toBe(true);
    expect(Value.Check(PutPreviewPolicySchema, { enabled: true, basicAuth: { user: "a:b", password: "x" } })).toBe(
      false
    );
  });

  test("a fork preview awaiting approval has no environment yet", () => {
    expect(
      Value.Check(PreviewSchema, {
        projectId: ID,
        pullRequest: 3,
        state: "awaiting_approval",
        slug: previewEnvironmentSlug(3),
        headRef: "feature",
        headSha: SHA,
        fork: true,
      })
    ).toBe(true);
    expect(previewEnvironmentName(3)).toBe("preview/pr-3");
  });

  test("path parameters carry GitHub ids as digits", () => {
    expect(Value.Check(GitInstallationParamsSchema, { installationId: "77" })).toBe(true);
    expect(Value.Check(GitInstallationParamsSchema, { installationId: "07" })).toBe(false);
    expect(Value.Check(GitInstallationParamsSchema, { installationId: "-1" })).toBe(false);
  });
});

describe("normalized events", () => {
  const base = { provider: "github", deliveryId: "d-1", installationId: 77, repository };

  test.each([
    { ...base, type: "push", ref: "refs/heads/main", branch: "main", headSha: SHA, deleted: false },
    { ...base, type: "tag", ref: "refs/tags/v1.0.0", tag: "v1.0.0", headSha: SHA, deleted: false },
    {
      ...base,
      type: "pull_request",
      action: "synchronize",
      number: 4,
      headSha: SHA,
      headRef: "feature",
      baseRef: "main",
      fork: false,
    },
    { ...base, type: "ci", sha: SHA, state: "success", source: "check_suite" },
    {
      provider: "github",
      deliveryId: "d-2",
      type: "installation",
      action: "created",
      installationId: 77,
      account: { login: "neotamia", type: "Organization" },
      repositoriesAdded: [{ ...repository, fullName: "neotamia/sample-app", private: false }],
    },
  ])("accepts a $type event", event => {
    expect(Value.Check(NormalizedGitEventSchema, event)).toBe(true);
    expect(JSON.parse(JSON.stringify(event))).toEqual(event);
  });

  test("refuses an unknown pull request action and an unknown event type", () => {
    const pullRequest = {
      ...base,
      type: "pull_request",
      action: "labeled",
      number: 4,
      headSha: SHA,
      headRef: "feature",
      baseRef: "main",
      fork: false,
    };
    expect(Value.Check(NormalizedGitEventSchema, pullRequest)).toBe(false);
    expect(Value.Check(NormalizedGitEventSchema, { ...base, type: "ping" })).toBe(false);
  });
});

describe("trigger patterns", () => {
  test.each([
    ["main", "main", true],
    ["main", "main2", false],
    ["v*", "v1.0.0", true],
    ["v*", "release/v1", false],
    ["release/*", "release/1.2", true],
    ["release/*", "release/1.2/hotfix", false],
    ["release/**", "release/1.2/hotfix", true],
    ["**", "feature/a/b", true],
    ["feature/**/done", "feature/done", true],
    ["feature/**/done", "feature/a/b/done", true],
    ["v?.?", "v1.2", true],
    ["v?.?", "v1.23", false],
    ["v1.0.*", "v1.0.3", true],
    ["v1.0.*", "v1x0x3", false],
    ["a+b", "a+b", true],
    ["a+b", "aab", false],
    ["**/done", "done", true],
    ["**/done", "a/b/done", true],
    ["**/done", "undone", false],
    ["a**b", "a/x/b", true],
    ["a*b*c", "abxbc", true],
    ["a*b*c", "ab/c", false],
    ["release/**/", "release/x", false],
    ["**", "", true],
    ["?", "/", false],
  ])("%s matches %s: %s", (pattern, name, expected) => {
    expect(matchTriggerPattern(pattern, name)).toBe(expected);
  });

  test("matches in linear time, whatever the stars (no ReDoS)", () => {
    // Each pattern backtracked exponentially as a RegExp: 8 groups took more than 120 s.
    const patterns = ["**a**a**a**a**a**a**a**ac", "*a*a*a*a*a*a*a*a*a*a*a*ac", `${"**a".repeat(80)}c`];
    const names = ["a".repeat(255), `${"a/".repeat(127)}a`];
    const started = performance.now();
    for (const pattern of patterns) {
      expect(validateTriggerPattern(pattern)).toEqual([]);
      for (const name of names) expect(matchTriggerPattern(pattern, name)).toBe(false);
    }
    expect(matchTriggerPattern(patterns[0]!, `${"a".repeat(200)}c`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test.each(["", " main", "refs/heads/main", "/main", "main/", "a//b", "a..b", "a@{1}", "-x", "a[bc]", "***", "a:b"])(
    "refuses %p",
    pattern => {
      const issues = validateTriggerPattern(pattern);
      expect(issues.map(entry => entry.code)).toEqual(["TRIGGER_PATTERN_INVALID"]);
      expect(matchTriggerPattern(pattern, pattern)).toBe(false);
    }
  );

  test("short ref names", () => {
    expect(shortRefName("refs/heads/release/1.2")).toEqual({ kind: "branch", name: "release/1.2" });
    expect(shortRefName("refs/tags/v1.0.0")).toEqual({ kind: "tag", name: "v1.0.0" });
    expect(shortRefName("refs/pull/3/head")).toBeNull();
  });
});

describe("additions to the M1 and M2 contracts", () => {
  test("the deployment triggers include the M3 git triggers", () => {
    for (const trigger of ["git_push", "git_tag", "pull_request"])
      expect(Value.Check(DeploymentTriggerSchema, trigger)).toBe(true);
  });

  test("a git source may name its repository link", () => {
    expect(Value.Check(GitSourceSchema, { url: "https://github.com/neotamia/sample-app", repositoryLinkId: ID })).toBe(
      true
    );
  });

  test("variables carry their profile", () => {
    expect(
      Value.Check(VariableSchema, { key: "A", value: "1", isSecret: false, profile: "preview", updatedAt: AT })
    ).toBe(true);
    expect(Value.Check(VariablesQuerySchema, { profile: "preview" })).toBe(true);
    expect(Value.Check(VariablesQuerySchema, { profile: "staging" })).toBe(false);
  });

  test("the M3 error codes and their statuses", () => {
    expect(ERROR_DETAILS.WEBHOOK_SIGNATURE_INVALID.status).toBe(401);
    expect(ERROR_DETAILS.GIT_APP_NOT_CONFIGURED.status).toBe(409);
    expect(ERROR_DETAILS.REPOSITORY_NOT_ACCESSIBLE.status).toBe(403);
    expect(ERROR_DETAILS.PREVIEW_LIMIT_REACHED.status).toBe(409);
    expect(ERROR_DETAILS.PREVIEW_FORK_NOT_APPROVED.status).toBe(403);
    expect(ERROR_DETAILS.TRIGGER_PATTERN_INVALID.status).toBe(422);
  });

  test("the App manifest asks for read access and deployments write", () => {
    expect(Object.entries(GITHUB_APP_PERMISSIONS).filter(([, level]) => level === "write")).toEqual([
      ["deployments", "write"],
    ]);
    expect(GITHUB_APP_EVENTS).toEqual(["push", "pull_request", "check_suite", "check_run", "status"]);
  });
});
