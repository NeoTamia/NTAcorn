import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AcornError, type LogSink } from "@neotamia/ntacorn-contracts";
import { createGitCliFetcher, gitEnvironment } from "@/index";

const FIXTURE = join(import.meta.dir, "../../../../../tests/fixtures/sample-app");
// Commits of the test repository ignore the user's configuration (signing, hooks, templates).
const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Acorn Test",
  GIT_AUTHOR_EMAIL: "test@acorn.invalid",
  GIT_COMMITTER_NAME: "Acorn Test",
  GIT_COMMITTER_EMAIL: "test@acorn.invalid",
};

let root: string;
let repo: string;
let url: string;
const shas: Record<string, string> = {};
let counter = 0;

function git(...args: string[]): string {
  const result = Bun.spawnSync({ cmd: ["git", "-C", repo, ...args], env: GIT_ENV });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function memoryLog(): LogSink & { lines: string[] } {
  const lines: string[] = [];
  return { lines, write: line => lines.push(line) };
}

const workdir = () => join(root, "work", String(++counter));
const fetcher = createGitCliFetcher({ allowFileUrls: true });

async function expectFailure(promise: Promise<unknown>, code: string, message?: RegExp): Promise<AcornError> {
  const error = await promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(AcornError);
  expect((error as AcornError).code).toBe(code as AcornError["code"]);
  if (message) expect((error as AcornError).message).toMatch(message);
  return error as AcornError;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "acorn-git-"));
  repo = join(root, "origin");
  await cp(FIXTURE, repo, { recursive: true });
  await mkdir(join(repo, "services/api"), { recursive: true });
  await writeFile(join(repo, "services/api/paas.yaml"), "version: 1\nbuild:\n  type: dockerfile\n");
  await symlink(tmpdir(), join(repo, "escape"));
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "--message", "initial");
  shas.initial = git("rev-parse", "HEAD");
  git("tag", "v1");
  git("switch", "--quiet", "--create", "feature");
  await writeFile(join(repo, "FEATURE"), "feature\n");
  git("add", "FEATURE");
  git("commit", "--quiet", "--message", "feature");
  shas.feature = git("rev-parse", "HEAD");
  // A pull request from a fork: its head is reachable from refs/pull/1/head only, as on GitHub.
  git("switch", "--quiet", "--create", "fork", "main");
  await writeFile(join(repo, "FORK"), "fork\n");
  git("add", "FORK");
  git("commit", "--quiet", "--message", "fork");
  shas.fork = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/1/head", shas.fork);
  git("switch", "--quiet", "main");
  git("branch", "--quiet", "-D", "fork");
  url = pathToFileURL(repo).href;
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("createGitCliFetcher on a file:// repository", () => {
  test("clones the default branch and returns its sha", async () => {
    const log = memoryLog();
    const dir = workdir();
    const fetched = await fetcher.fetch({ url }, { signal: new AbortController().signal, workdir: dir, log });
    expect(fetched.commitSha).toBe(shas.initial as string);
    expect(fetched.path).toEndWith(`/work/${counter}`);
    expect(await readFile(join(fetched.path, "paas.yaml"), "utf8")).toContain("type: dockerfile");
    expect(log.lines[0]).toBe(`Cloning ${url}`);
    // Full clone: the other branch is there too.
    const branches = Bun.spawnSync({ cmd: ["git", "-C", dir, "branch", "-r"], env: GIT_ENV }).stdout.toString();
    expect(branches).toContain("origin/feature");
  });

  test.each([
    ["feature", "feature"],
    ["refs/heads/feature", "feature"],
    ["v1", "initial"],
    ["refs/tags/v1", "initial"],
  ])("checks out the ref %s", async (ref, expected) => {
    const fetched = await fetcher.fetch(
      { url, ref },
      { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
    );
    expect(fetched.commitSha).toBe(shas[expected] as string);
  });

  test("checks out a full or abbreviated sha", async () => {
    const sha = shas.feature as string;
    const fetched = await Promise.all(
      [sha, sha.slice(0, 10)].map(ref =>
        fetcher.fetch({ url, ref }, { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() })
      )
    );
    for (const source of fetched) {
      expect(source.commitSha).toBe(sha);
      expect(Bun.file(join(source.path, "FEATURE")).size).toBeGreaterThan(0);
    }
  });

  test("fetches a sha outside the cloned branches and tags, as a fork's pull request head", async () => {
    const result = await fetcher.fetch(
      { url, ref: shas.fork as string },
      { workdir: workdir(), signal: new AbortController().signal, log: memoryLog() }
    );
    expect(result.commitSha).toBe(shas.fork as string);
    expect(await readFile(join(result.path, "FORK"), "utf8")).toBe("fork\n");
  });

  test("asks before fetching a commit no branch or tag holds (NTA-115)", async () => {
    // A manual deployment of a fork's unapproved head: the pipeline says no, before any fetch.
    const asked: string[] = [];
    const refused = await fetcher
      .fetch(
        { url, ref: shas.fork as string },
        {
          workdir: workdir(),
          signal: new AbortController().signal,
          log: memoryLog(),
          allowCommitOutsideRefs: async sha => {
            asked.push(sha);
            return false;
          },
        }
      )
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AcornError);
    expect(refused).toMatchObject({ code: "PREVIEW_FORK_NOT_APPROVED" });
    expect(asked).toEqual([shas.fork as string]);
    // A commit of a branch is never asked about; an approved head is fetched.
    const branch = await fetcher.fetch(
      { url, ref: shas.feature as string },
      {
        workdir: workdir(),
        signal: new AbortController().signal,
        log: memoryLog(),
        allowCommitOutsideRefs: async () => false,
      }
    );
    expect(branch.commitSha).toBe(shas.feature as string);
    const approved = await fetcher.fetch(
      { url, ref: shas.fork as string },
      {
        workdir: workdir(),
        signal: new AbortController().signal,
        log: memoryLog(),
        allowCommitOutsideRefs: async () => true,
      }
    );
    expect(approved.commitSha).toBe(shas.fork as string);
  });

  test("applies GitSource.path", async () => {
    const dir = workdir();
    const fetched = await fetcher.fetch(
      { url, path: "services/api" },
      { signal: new AbortController().signal, workdir: dir, log: memoryLog() }
    );
    expect(fetched.path).toEndWith("/services/api");
  });

  test.each([
    ["../outside", /stay inside/],
    ["/etc", /stay inside/],
    ["escape", /stay inside/],
    ["missing", /does not exist/],
    ["paas.yaml", /not a directory/],
  ])("refuses the source path %s", async (path, message) => {
    await expectFailure(
      fetcher.fetch({ url, path }, { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }),
      "SOURCE_FETCH_FAILED",
      message
    );
  });

  test("fails on an unknown ref or repository", async () => {
    await expectFailure(
      fetcher.fetch(
        { url, ref: "nope" },
        { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
      ),
      "SOURCE_FETCH_FAILED",
      /"nope" was not found/
    );
    await expectFailure(
      fetcher.fetch(
        { url: pathToFileURL(join(root, "missing")).href },
        { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
      ),
      "SOURCE_FETCH_FAILED",
      /not found/
    );
  });

  test("refuses file:// without the test flag and a non-empty workdir", async () => {
    await expectFailure(
      createGitCliFetcher().fetch(
        { url },
        { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
      ),
      "SOURCE_FETCH_FAILED",
      /https/
    );
    const dir = workdir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "stale"), "");
    await expectFailure(
      fetcher.fetch({ url }, { signal: new AbortController().signal, workdir: dir, log: memoryLog() }),
      "SOURCE_FETCH_FAILED",
      /not empty/
    );
  });

  test("cancels: before the start, and by killing a running git", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expectFailure(
      fetcher.fetch({ url }, { signal: aborted.signal, workdir: workdir(), log: memoryLog() }),
      "CANCELLED"
    );

    // A git that hangs stands for a slow clone.
    const slowGit = join(root, "slow-git");
    await writeFile(slowGit, "#!/bin/sh\nexec sleep 30\n");
    await chmod(slowGit, 0o755);
    const controller = new AbortController();
    const started = Date.now();
    const pending = createGitCliFetcher({ allowFileUrls: true, gitBinary: slowGit }).fetch(
      { url },
      { signal: controller.signal, workdir: workdir(), log: memoryLog() }
    );
    setTimeout(() => controller.abort(), 200);
    await expectFailure(pending, "CANCELLED");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("credentials", () => {
  const token = "ghp_acorn_test_token_0123456789";

  test("refuse a credential without a resolver", async () => {
    await expectFailure(
      createGitCliFetcher().fetch(
        { url: "https://127.0.0.1:1/acme/api.git", credentialRef: { provider: "env", key: "GIT_TOKEN" } },
        { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
      ),
      "UNSUPPORTED"
    );
  });

  test("keep the token out of the error, its details and the log", async () => {
    const log = memoryLog();
    const error = await expectFailure(
      createGitCliFetcher({ resolveToken: async () => token }).fetch(
        { url: "https://127.0.0.1:1/acme/api.git", credentialRef: { provider: "env", key: "GIT_TOKEN" } },
        { signal: new AbortController().signal, workdir: workdir(), log }
      ),
      "SOURCE_FETCH_FAILED",
      /could not be reached/
    );
    const visible = JSON.stringify({ message: error.message, details: error.details, log: log.lines });
    expect(visible).not.toContain(token);
    expect(error.details).toMatchObject({ url: "https://127.0.0.1:1/acme/api.git" });
  });

  test("reach git through the helper, for the source origin only", () => {
    const env = gitEnvironment({
      base: process.env,
      allowedProtocols: ["https"],
      credential: { origin: "https://git.example.com", username: "x-access-token", token },
    });
    const fill = (host: string) =>
      Bun.spawnSync({
        cmd: ["git", "credential", "fill"],
        env,
        stdin: new TextEncoder().encode(`protocol=https\nhost=${host}\n\n`),
      });
    const own = fill("git.example.com");
    expect(own.exitCode).toBe(0);
    expect(own.stdout.toString()).toContain(`username=x-access-token\npassword=${token}`);
    // Another host gets nothing, and git may not prompt for it.
    const other = fill("evil.example.com");
    expect(other.exitCode).not.toBe(0);
    expect(other.stdout.toString()).not.toContain(token);
  });

  test("refuse a token that would break the credential protocol", async () => {
    await expectFailure(
      createGitCliFetcher({ resolveToken: async () => `${token}\nhost=evil` }).fetch(
        { url: "https://127.0.0.1:1/acme/api.git", credentialRef: { provider: "env", key: "GIT_TOKEN" } },
        { signal: new AbortController().signal, workdir: workdir(), log: memoryLog() }
      ),
      "SOURCE_FETCH_FAILED",
      /invalid/
    );
  });

  test("use the credential of a repository link given by the pipeline (M3), out of the log", async () => {
    const log = memoryLog();
    const error = await expectFailure(
      createGitCliFetcher().fetch(
        { url: "https://127.0.0.1:1/acme/api.git", repositoryLinkId: "0194f5a0-0000-7000-8000-0000000000aa" },
        {
          signal: new AbortController().signal,
          workdir: workdir(),
          log,
          credential: { username: "x-access-token", token },
        }
      ),
      "SOURCE_FETCH_FAILED",
      /could not be reached/
    );
    expect(JSON.stringify({ message: error.message, details: error.details, log: log.lines })).not.toContain(token);
    await expectFailure(
      createGitCliFetcher().fetch(
        { url: "https://127.0.0.1:1/acme/api.git" },
        {
          signal: new AbortController().signal,
          workdir: workdir(),
          log: memoryLog(),
          credential: { username: "x\nhost=evil", token },
        }
      ),
      "SOURCE_FETCH_FAILED",
      /invalid/
    );
  });
});
