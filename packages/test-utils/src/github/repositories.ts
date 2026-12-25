import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Git repositories of the fake GitHub: plain working directories driven by the git CLI, cloned over
// file:// (the git-cli fetcher accepts it under `allowFileUrls`). Commits are deterministic in
// author and committer, not in time.

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fake GitHub",
  GIT_AUTHOR_EMAIL: "fake-github@example.invalid",
  GIT_COMMITTER_NAME: "Fake GitHub",
  GIT_COMMITTER_EMAIL: "fake-github@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

export async function git(dir: string, args: string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: ["git", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    cwd: dir,
    env: { ...process.env, ...GIT_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout;
}

export interface CommitInput {
  branch: string;
  /** Path to content; null deletes the file. */
  files: Record<string, string | null>;
  message?: string | undefined;
}

export async function initRepository(
  dir: string,
  options: { defaultBranch: string; files?: Record<string, string> | undefined; fromDirectory?: string | undefined }
): Promise<string> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "--quiet", `--initial-branch=${options.defaultBranch}`]);
  if (options.fromDirectory) await cp(options.fromDirectory, dir, { recursive: true });
  await writeFiles(dir, options.files ?? {});
  await git(dir, ["add", "--all"]);
  await git(dir, ["commit", "--quiet", "--allow-empty", "-m", "Initial commit"]);
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

async function writeFiles(dir: string, files: Record<string, string | null>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      const target = join(dir, path);
      if (!target.startsWith(`${dir}/`)) throw new Error(`The path ${path} leaves the repository`);
      if (content === null) return rm(target, { force: true });
      await mkdir(dirname(target), { recursive: true });
      return writeFile(target, content);
    })
  );
}

export async function commit(dir: string, defaultBranch: string, input: CommitInput): Promise<string> {
  const exists = (await git(dir, ["branch", "--list", input.branch])).trim().length > 0;
  await git(
    dir,
    exists ? ["checkout", "--quiet", input.branch] : ["checkout", "--quiet", "-b", input.branch, defaultBranch]
  );
  await writeFiles(dir, input.files);
  await git(dir, ["add", "--all"]);
  await git(dir, ["commit", "--quiet", "--allow-empty", "-m", input.message ?? `Update ${input.branch}`]);
  const sha = (await git(dir, ["rev-parse", "HEAD"])).trim();
  // The default branch stays checked out, so that a clone without a ref gets it.
  await git(dir, ["checkout", "--quiet", defaultBranch]);
  return sha;
}

/** Full SHA of a branch, tag or SHA; null when unknown. */
export async function resolveRef(dir: string, ref: string): Promise<string | null> {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-")) return null;
  try {
    return (await git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

/** A file at a commit; null when absent. */
export async function readBlob(dir: string, sha: string, path: string): Promise<Uint8Array | null> {
  if (path.split("/").includes("..")) return null;
  const child = Bun.spawn({
    cmd: ["git", "cat-file", "blob", `${sha}:${path}`],
    cwd: dir,
    env: { ...process.env, ...GIT_ENV },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [bytes, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
  return code === 0 ? bytes : null;
}
