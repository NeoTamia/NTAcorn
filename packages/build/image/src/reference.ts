// Docker image references (distribution/reference grammar), checked before any docker call so
// that a reference can never be read as an option, and matched against the RepoDigests of a pull.

export interface ImageReference {
  /** Registry host, absent for Docker Hub short names. */
  domain?: string | undefined;
  /** Repository path, `library/nginx` style for Docker Hub official images. */
  path: string;
  tag?: string | undefined;
  digest?: string | undefined;
}

const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const DOMAIN =
  /^(?:(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*|\[[0-9a-fA-F:]+\])(?::[0-9]+)?$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}$/;
const MAX_NAME = 255;

/** Parses `[domain/]path[:tag][@digest]`; null when the reference is invalid. */
export function parseImageReference(value: string): ImageReference | null {
  let rest = value;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) return null;
  }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  if (rest.length === 0 || rest.length > MAX_NAME) return null;
  const parts = rest.split("/");
  let domain: string | undefined;
  const first = parts[0] ?? "";
  // Docker reads the first component as a registry only when it looks like a host.
  if (
    parts.length > 1 &&
    (first.includes(".") || first.includes(":") || first === "localhost" || first !== first.toLowerCase())
  ) {
    if (!DOMAIN.test(first)) return null;
    domain = first;
    parts.shift();
  }
  if (!parts.every(part => PATH_COMPONENT.test(part))) return null;
  return { domain, path: parts.join("/"), tag, digest };
}

/** Name Docker shows for a repository: no `docker.io/` registry, no `library/` namespace. */
export function familiarName(reference: Pick<ImageReference, "domain" | "path">): string {
  const hub =
    reference.domain === undefined || reference.domain === "docker.io" || reference.domain === "index.docker.io";
  if (!hub) return `${reference.domain}/${reference.path}`;
  return reference.path.startsWith("library/") ? reference.path.slice("library/".length) : reference.path;
}

const SHA256 = /^sha256:[0-9a-f]{64}$/;

/**
 * Digest of the pulled reference among the image's RepoDigests (`name@sha256:...`): the reference's
 * own digest when it is pinned, else the entry of the same repository.
 */
export function selectDigest(reference: ImageReference, repoDigests: readonly string[]): string | undefined {
  if (reference.digest !== undefined) return SHA256.test(reference.digest) ? reference.digest : undefined;
  const wanted = familiarName(reference);
  for (const entry of repoDigests) {
    const at = entry.lastIndexOf("@");
    const parsed = at === -1 ? null : parseImageReference(entry.slice(0, at));
    const digest = entry.slice(at + 1);
    if (parsed && familiarName(parsed) === wanted && SHA256.test(digest)) return digest;
  }
  return undefined;
}
