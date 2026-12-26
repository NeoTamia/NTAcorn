// Pure helpers of the git fetcher: URL and ref validation, the environment of the git process,
// argument lists, redaction and failure classification. Kept apart from the process handling so
// that unit tests cover them without spawning git.

export type GitUrlCheck =
  | { ok: true; url: URL; protocol: "https" | "file"; /** Safe to log and to show. */ display: string }
  | { ok: false; reason: string };

/** Accepts `https` URLs, and `file` ones when allowed. Refuses credentials, queries and fragments. */
export function checkGitUrl(value: string, allowFileUrls: boolean): GitUrlCheck {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "The Git URL is not a valid URL" };
  }
  const protocol = url.protocol.slice(0, -1);
  if (protocol !== "https" && !(protocol === "file" && allowFileUrls))
    return { ok: false, reason: allowFileUrls ? "Git URLs must use https or file" : "Git URLs must use https" };
  // Never echo such a URL: it may hold a token. Credentials go through a credential reference.
  if (url.username !== "" || url.password !== "")
    return { ok: false, reason: "Git URLs must not embed credentials; use a credential reference" };
  if (url.search !== "" || url.hash !== "")
    return { ok: false, reason: "Git URLs must not carry a query or a fragment" };
  if (protocol === "https" && url.hostname === "") return { ok: false, reason: "The Git URL has no host" };
  if (protocol === "file" && url.host !== "") return { ok: false, reason: "file URLs must not name a host" };
  return { ok: true, url, protocol, display: `${url.protocol}//${url.host}${url.pathname}` };
}

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/** A branch, a tag or a commit sha; refuses anything git could read as an option or a revision expression. */
export function isSafeRef(ref: string): boolean {
  return (
    ref.length <= 255 &&
    REF_PATTERN.test(ref) &&
    !ref.includes("..") &&
    !ref.includes("//") &&
    !ref.endsWith("/") &&
    !ref.endsWith(".") &&
    !ref.endsWith(".lock")
  );
}

const SHA_PATTERN = /^[0-9a-f]{7,64}$/;

/** Revisions tried in order to resolve a ref after a full clone: branch, tag, then commit sha. */
export function refCandidates(ref: string | undefined): string[] {
  if (ref === undefined) return ["HEAD"];
  if (ref.startsWith("refs/heads/")) return [`refs/remotes/origin/${ref.slice("refs/heads/".length)}`];
  if (ref.startsWith("refs/tags/")) return [ref];
  const candidates = [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`];
  if (SHA_PATTERN.test(ref)) candidates.push(ref);
  return candidates;
}

/** Full clone without checkout: the sha is checked out afterwards (NTA-14 wants the whole repository). */
export function cloneArgs(git: string, url: string, directory: string): string[] {
  return [git, "clone", "--no-checkout", "--quiet", "--", url, directory];
}

/** A full commit sha: the only ref fetched on its own after the clone (see fetchShaArgs). */
export const isFullSha = (ref: string | undefined): ref is string =>
  ref !== undefined && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref);

/**
 * Fetches one commit the clone did not bring: a clone gets branches and tags only, while the head of
 * a pull request from a fork lives at `refs/pull/<n>/head` (GitHub serves a fetch by its sha).
 */
export function fetchShaArgs(git: string, directory: string, sha: string): string[] {
  return [git, "-C", directory, "fetch", "--quiet", "--no-tags", "origin", "--end-of-options", sha];
}

export function revParseArgs(git: string, directory: string, revision: string): string[] {
  return [git, "-C", directory, "rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`];
}

export function checkoutArgs(git: string, directory: string, sha: string): string[] {
  return [git, "-C", directory, "checkout", "--quiet", "--detach", sha, "--"];
}

/** Variables passed through to git from the parent process: proxies and CA bundles only. */
const PASSTHROUGH = [
  "PATH",
  "HOME",
  "TMPDIR",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

export const TOKEN_ENV = "ACORN_GIT_TOKEN";
export const USERNAME_ENV = "ACORN_GIT_USERNAME";

/**
 * Answers `get` with the credentials held in the environment of the git process. The script itself
 * holds no secret, so it may appear in a process listing; the token only lives in the environment.
 */
const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; printf 'username=%s\\npassword=%s\\n' "$${USERNAME_ENV}" "$${TOKEN_ENV}"; }; f`;

export interface GitCredential {
  /** `https://host[:port]`: the helper only answers for this origin. */
  origin: string;
  username: string;
  token: string;
}

/**
 * Environment of every git process: no system or user configuration, no prompt, only the allowed
 * transports (this also covers redirects), and the token, if any, through a credential helper.
 */
export function gitEnvironment(input: {
  base: Record<string, string | undefined>;
  allowedProtocols: readonly string[];
  credential?: GitCredential | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH) {
    const value = input.base[key];
    if (value !== undefined) env[key] = value;
  }
  const config: [string, string][] = [
    ["core.hooksPath", "/dev/null"],
    ["core.fsmonitor", "false"],
    ["credential.helper", ""],
  ];
  if (input.credential) {
    config.push([`credential.${input.credential.origin}.helper`, CREDENTIAL_HELPER]);
    env[USERNAME_ENV] = input.credential.username;
    env[TOKEN_ENV] = input.credential.token;
  }
  Object.assign(env, {
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_ASKPASS: "/bin/false",
    GIT_ALLOW_PROTOCOL: input.allowedProtocols.join(":"),
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_CONFIG_COUNT: String(config.length),
  });
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

const USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;

/** Masks the given secrets and any URL credentials before a line reaches a log. */
export function redact(line: string, secrets: readonly string[]): string {
  let result = line.replace(USERINFO, "$1***@");
  for (const secret of secrets) if (secret.length > 0) result = result.split(secret).join("***");
  return result;
}

/** Safe message for a failed clone, from git's stderr. The raw output itself never leaves the log. */
export function classifyCloneFailure(stderr: readonly string[]): string {
  const text = stderr.join("\n").toLowerCase();
  if (
    /authentication failed|could not read (username|password)|terminal prompts disabled|returned error: 40[13]/.test(
      text
    )
  )
    return "Authentication to the Git repository failed";
  if (/transport '[^']*' not allowed|unsupported protocol/.test(text)) return "The Git URL scheme is not allowed";
  if (/could not resolve host|failed to connect|connection refused|timed out|network is unreachable/.test(text))
    return "The Git host could not be reached";
  if (/not found|does not appear to be a git repository|does not exist|returned error: 404/.test(text))
    return "The Git repository was not found or is not accessible";
  return "git clone failed";
}
