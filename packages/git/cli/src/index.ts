// Public API of @neotamia/ntacorn-git-cli (lot D): SourceFetcher on the git CLI (full clone, then
// checkout). https URLs only, file:// behind `allowFileUrls` for tests. Tokens go through the
// environment of the git process, never in a logged URL.
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AcornError,
  normalizeRepoPath,
  type FetchedSource,
  type GitSource,
  type LogSink,
  type SourceFetchContext,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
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
  type GitCredential,
} from "./git";
import { run } from "@neotamia/ntacorn-process";

export {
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
} from "./git";
export type { GitCredential, GitUrlCheck } from "./git";

export interface GitCliFetcherOptions {
  /** Test only. */
  allowFileUrls?: boolean | undefined;
  /** Resolves a credentialRef to a token (M1: none). */
  resolveToken?: ((ref: { provider: string; key: string }) => Promise<string>) | undefined;
  /** Username sent with a token. Default "x-access-token" (GitHub; GitLab accepts any name). */
  tokenUsername?: string | undefined;
  /** git binary. Default "git" from PATH. */
  gitBinary?: string | undefined;
}

const DEFAULT_TOKEN_USERNAME = "x-access-token";

function fetchFailed(message: string, details?: Record<string, string | number | boolean>): AcornError {
  return new AcornError("SOURCE_FETCH_FAILED", message, details);
}

function cancelled(): AcornError {
  return new AcornError("CANCELLED", "The source fetch was cancelled");
}

async function ensureEmptyDirectory(directory: string): Promise<void> {
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length > 0) throw fetchFailed("The checkout directory is not empty");
  await mkdir(directory, { recursive: true });
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Applies GitSource.path inside the checkout, following symlinks, and refuses anything outside it. */
export async function resolveSourcePath(root: string, path: string | undefined): Promise<string> {
  const normalized = normalizeRepoPath(path ?? ".");
  if (normalized === null) throw fetchFailed("The source path must stay inside the repository");
  const realRoot = await realpath(root);
  let target: string;
  try {
    target = await realpath(join(realRoot, normalized));
  } catch {
    throw fetchFailed("The source path does not exist in the repository");
  }
  if (!isInside(realRoot, target)) throw fetchFailed("The source path must stay inside the repository");
  if (!(await stat(target)).isDirectory()) throw fetchFailed("The source path is not a directory");
  return target;
}

export function createGitCliFetcher(options: GitCliFetcherOptions = {}): SourceFetcher {
  const git = options.gitBinary ?? "git";
  const allowFileUrls = options.allowFileUrls ?? false;

  async function credentialFor(
    source: GitSource,
    origin: string,
    given: SourceFetchContext["credential"]
  ): Promise<GitCredential | undefined> {
    let token: string;
    let username = options.tokenUsername ?? DEFAULT_TOKEN_USERNAME;
    // M3: the short-lived credential of a repository link wins over a stored credentialRef.
    if (given) {
      token = given.token;
      username = given.username;
    } else if (!source.credentialRef) return undefined;
    else {
      if (!options.resolveToken) throw new AcornError("UNSUPPORTED", "Git credentials are not supported yet");
      try {
        token = await options.resolveToken(source.credentialRef);
      } catch {
        throw fetchFailed("The Git credential could not be resolved");
      }
    }
    // A line break would let the token inject fields into git's credential protocol.
    const control = (value: string) =>
      [...value].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
    if (token.length === 0 || control(token) || username.length === 0 || control(username))
      throw fetchFailed("The Git credential is invalid");
    return { origin, token, username };
  }

  return {
    async fetch(source, ctx): Promise<FetchedSource> {
      if (ctx.signal.aborted) throw cancelled();
      const checked = checkGitUrl(source.url, allowFileUrls);
      if (!checked.ok) throw fetchFailed(checked.reason);
      if (source.ref !== undefined && !isSafeRef(source.ref)) throw fetchFailed("The Git ref is not valid");

      const credential =
        checked.protocol === "https" ? await credentialFor(source, checked.url.origin, ctx.credential) : undefined;
      const secrets = credential ? [credential.token] : [];
      const log: LogSink = { write: line => ctx.log.write(redact(line, secrets)) };
      const env = gitEnvironment({
        base: process.env,
        allowedProtocols: allowFileUrls ? ["https", "file"] : ["https"],
        credential,
      });
      const directory = resolve(ctx.workdir);
      await ensureEmptyDirectory(directory);

      const exec = async (cmd: string[], onLine?: (line: string) => void) => {
        let result: Awaited<ReturnType<typeof run>>;
        try {
          result = await run(cmd, { env, signal: ctx.signal, onLine });
        } catch (error) {
          if (ctx.signal.aborted) throw cancelled();
          if ((error as NodeJS.ErrnoException).code === "ENOENT") throw fetchFailed("The git binary was not found");
          throw fetchFailed("git could not be started");
        }
        // A killed process exits non-zero: report the cancellation, not a git failure.
        if (ctx.signal.aborted) throw cancelled();
        return result;
      };

      log.write(`Cloning ${checked.display}`);
      const clone = await exec(cloneArgs(git, checked.url.href, directory), line => log.write(line));
      if (clone.exitCode !== 0)
        throw fetchFailed(classifyCloneFailure(clone.stderrTail), { url: checked.display, exitCode: clone.exitCode });

      let sha: string | undefined;
      for (const revision of refCandidates(source.ref)) {
        // oxlint-disable-next-line no-await-in-loop -- candidates are tried in order, the first match wins
        const result = await exec(revParseArgs(git, directory, revision));
        if (result.exitCode === 0) {
          sha = result.stdout.trim();
          break;
        }
      }
      // A pull request head from a fork is outside the cloned branches and tags: fetch it by sha,
      // once the pipeline said this commit may deploy (NTA-115).
      if (sha === undefined && isFullSha(source.ref)) {
        if (ctx.allowCommitOutsideRefs && !(await ctx.allowCommitOutsideRefs(source.ref)))
          throw new AcornError(
            "PREVIEW_FORK_NOT_APPROVED",
            `No branch or tag holds commit ${source.ref.slice(0, 12)}: only an approved pull request deploys it`
          );
        const fetched = await exec(fetchShaArgs(git, directory, source.ref), line => log.write(line));
        if (fetched.exitCode === 0) {
          const result = await exec(revParseArgs(git, directory, source.ref));
          if (result.exitCode === 0) sha = result.stdout.trim();
        }
      }
      if (sha === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha))
        throw fetchFailed(
          source.ref === undefined ? "The Git repository has no commit" : `The Git ref "${source.ref}" was not found`
        );

      const checkout = await exec(checkoutArgs(git, directory, sha), line => log.write(line));
      if (checkout.exitCode !== 0) throw fetchFailed("git checkout failed", { exitCode: checkout.exitCode });
      log.write(`Checked out ${sha}`);

      return { path: await resolveSourcePath(directory, source.path), commitSha: sha };
    },
  };
}
