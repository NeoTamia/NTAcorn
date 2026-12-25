// Build paths of a dockerfile build, resolved inside the checkout. Symlinks are followed before the
// check, so that a link in the repository cannot point the build at a file of the host.
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { AcornError, normalizeRepoPath } from "@neotamia/ntacorn-contracts";

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolves a repository-relative path inside `root`; throws BUILD_FAILED with a safe message. */
export async function resolveInside(
  root: string,
  path: string,
  kind: "file" | "directory",
  label: string
): Promise<string> {
  const normalized = normalizeRepoPath(path);
  if (normalized === null) throw new AcornError("BUILD_FAILED", `The ${label} path must stay inside the repository`);
  const realRoot = await realpath(root);
  let target: string;
  try {
    target = await realpath(join(realRoot, normalized));
  } catch {
    throw new AcornError("BUILD_FAILED", `The ${label} ${normalized} does not exist in the repository`);
  }
  if (!isInside(realRoot, target))
    throw new AcornError("BUILD_FAILED", `The ${label} path must stay inside the repository`);
  const info = await stat(target);
  if (kind === "file" ? !info.isFile() : !info.isDirectory())
    throw new AcornError("BUILD_FAILED", `The ${label} ${normalized} is not a ${kind}`);
  return target;
}
