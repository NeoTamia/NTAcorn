import { describe, expect, test } from "bun:test";
import {
  checkGitUrl,
  checkoutArgs,
  classifyCloneFailure,
  cloneArgs,
  fetchShaArgs,
  gitEnvironment,
  isFullSha,
  isSafeRef,
  redact,
  refCandidates,
  revParseArgs,
} from "@/index";

describe("checkGitUrl", () => {
  test("accepts https and gives a display URL", () => {
    const checked = checkGitUrl("https://github.com/acme/api.git", false);
    expect(checked).toMatchObject({ ok: true, protocol: "https", display: "https://github.com/acme/api.git" });
  });

  test("refuses file URLs unless allowed", () => {
    expect(checkGitUrl("file:///tmp/repo", false)).toEqual({ ok: false, reason: "Git URLs must use https" });
    expect(checkGitUrl("file:///tmp/repo", true)).toMatchObject({ ok: true, display: "file:///tmp/repo" });
  });

  test.each(["http://github.com/acme/api.git", "ssh://git@github.com/acme/api.git", "git://host/repo", "not a url"])(
    "refuses %s",
    url => {
      expect(checkGitUrl(url, true).ok).toBe(false);
    }
  );

  test("refuses embedded credentials without echoing them", () => {
    const checked = checkGitUrl("https://user:s3cr3t-token@github.com/acme/api.git", false);
    expect(checked.ok).toBe(false);
    expect(JSON.stringify(checked)).not.toContain("s3cr3t-token");
    expect(checkGitUrl("https://ghp_token@github.com/acme/api.git", false).ok).toBe(false);
  });

  test("refuses queries, fragments and file hosts", () => {
    expect(checkGitUrl("https://gitlab.com/acme/api.git?private_token=x", false).ok).toBe(false);
    expect(checkGitUrl("https://gitlab.com/acme/api.git#main", false).ok).toBe(false);
    expect(checkGitUrl("file://host/tmp/repo", true).ok).toBe(false);
  });
});

describe("refs", () => {
  test.each(["main", "feature/login", "v1.2.3", "0123abc", "release-2026_12"])("accepts %s", ref => {
    expect(isSafeRef(ref)).toBe(true);
  });

  test.each([
    "-c",
    "--upload-pack=touch",
    "main..dev",
    "HEAD~1",
    "main^",
    "a b",
    "x@{1}",
    "dir/",
    "x.lock",
    "a//b",
    "",
  ])("refuses %p", ref => {
    expect(isSafeRef(ref)).toBe(false);
  });

  test("tries the branch, the tag, then the sha", () => {
    expect(refCandidates(undefined)).toEqual(["HEAD"]);
    expect(refCandidates("main")).toEqual(["refs/remotes/origin/main", "refs/tags/main"]);
    expect(refCandidates("0123abc")).toEqual(["refs/remotes/origin/0123abc", "refs/tags/0123abc", "0123abc"]);
    expect(refCandidates("refs/heads/dev")).toEqual(["refs/remotes/origin/dev"]);
    expect(refCandidates("refs/tags/v1")).toEqual(["refs/tags/v1"]);
  });
});

describe("arguments", () => {
  test("clones fully without checkout, the URL after --", () => {
    expect(cloneArgs("git", "https://github.com/acme/api.git", "/work/d1")).toEqual([
      "git",
      "clone",
      "--no-checkout",
      "--quiet",
      "--",
      "https://github.com/acme/api.git",
      "/work/d1",
    ]);
  });

  test("resolves a revision to a commit and checks out a detached sha", () => {
    expect(revParseArgs("git", "/w", "refs/tags/v1")).toEqual([
      "git",
      "-C",
      "/w",
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      "refs/tags/v1^{commit}",
    ]);
    expect(fetchShaArgs("git", "/w", "a".repeat(40))).toEqual([
      "git",
      "-C",
      "/w",
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      "--end-of-options",
      "a".repeat(40),
    ]);
    expect([
      isFullSha("a".repeat(40)),
      isFullSha("a".repeat(64)),
      isFullSha("a".repeat(10)),
      isFullSha("main"),
    ]).toEqual([true, true, false, false]);
    expect(checkoutArgs("git", "/w", "a".repeat(40))).toEqual([
      "git",
      "-C",
      "/w",
      "checkout",
      "--quiet",
      "--detach",
      "a".repeat(40),
      "--",
    ]);
  });
});

describe("gitEnvironment", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/home/acorn",
    ACORN_ADMIN_TOKEN: "admin-secret",
    https_proxy: "http://proxy",
  };

  test("isolates git from the user configuration and the parent environment", () => {
    const env = gitEnvironment({ base, allowedProtocols: ["https"] });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/acorn",
      https_proxy: "http://proxy",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https",
    });
    expect(env.ACORN_ADMIN_TOKEN).toBeUndefined();
    expect(env.ACORN_GIT_TOKEN).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper");
    expect(env.GIT_CONFIG_VALUE_2).toBe("");
  });

  test("passes the token in the environment only, behind an origin-scoped helper", () => {
    const token = "ghp_0123456789secret";
    const env = gitEnvironment({
      base,
      allowedProtocols: ["https"],
      credential: { origin: "https://github.com", username: "x-access-token", token },
    });
    expect(env.ACORN_GIT_TOKEN).toBe(token);
    expect(env.ACORN_GIT_USERNAME).toBe("x-access-token");
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(env.GIT_CONFIG_KEY_3).toBe("credential.https://github.com.helper");
    const helper = env.GIT_CONFIG_VALUE_3 ?? "";
    expect(helper).not.toContain(token);
    expect(helper).toContain("$ACORN_GIT_TOKEN");
    // The helper must not leak into the arguments either.
    expect(cloneArgs("git", "https://github.com/acme/api.git", "/w").join(" ")).not.toContain(token);
  });
});

describe("redact", () => {
  test("masks the secrets and URL credentials", () => {
    expect(redact("fatal: token ghp_abc rejected", ["ghp_abc"])).toBe("fatal: token *** rejected");
    expect(redact("remote: https://user:pw@host/x.git", [])).toBe("remote: https://***@host/x.git");
    expect(redact("nothing here", [""])).toBe("nothing here");
  });
});

describe("classifyCloneFailure", () => {
  test.each([
    ["fatal: Authentication failed for 'https://github.com/acme/api.git/'", "Authentication"],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "Authentication"],
    ["fatal: repository 'https://github.com/acme/missing.git/' not found", "not found"],
    ["fatal: '/tmp/x' does not appear to be a git repository", "not found"],
    ["fatal: unable to access 'https://127.0.0.1:1/x.git/': Failed to connect to 127.0.0.1 port 1", "reached"],
    ["fatal: transport 'http' not allowed", "scheme"],
    ["something else", "git clone failed"],
  ])("%s", (stderr, expected) => {
    const message = classifyCloneFailure([stderr]);
    expect(message).toContain(expected);
    expect(message).not.toContain("github.com");
  });
});
