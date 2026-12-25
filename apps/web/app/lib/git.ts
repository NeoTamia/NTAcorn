import type { Environment, PreviewPolicy, RepositoryLink } from "@neotamia/ntacorn-contracts";
import type { ApiFailure } from "~/lib/api-error";

// Read views of the Git integration (M3). The API never returns the App's secrets nor the preview
// basic auth password, so these views have nothing to hide.

/**
 * A 404 on GET /resources/:id/repository once the resource itself loaded: the resource has no link.
 * RESOURCE_NOT_FOUND stays an error.
 */
export function isUnlinked(failure: ApiFailure | undefined): boolean {
  return failure?.status === 404 && failure.code !== "RESOURCE_NOT_FOUND";
}

/** GET /git/github/app before `acorn git app setup`. */
export function isAppMissing(failure: ApiFailure | undefined): boolean {
  return failure?.code === "GIT_APP_NOT_CONFIGURED";
}

/** The linked directory on GitHub (M3 links GitHub repositories only). */
export function repositoryUrl(link: RepositoryLink): string {
  const base = `https://github.com/${link.owner}/${link.repo}`;
  return link.path ? `${base}/tree/${encodeURIComponent(link.defaultBranch)}/${link.path}` : base;
}

/** The template environment of a policy, or the default rule of M3-F when none is set. */
export function templateLabel(policy: PreviewPolicy, environments: readonly Environment[]): string {
  if (!policy.templateEnvironmentId) {
    const staging = environments.find(environment => environment.slug === "staging");
    return `${staging ? staging.name : "Production"} (default)`;
  }
  const template = environments.find(environment => environment.id === policy.templateEnvironmentId);
  return template?.name ?? policy.templateEnvironmentId.slice(0, 8);
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "168h" as "7 days", "90m" as "90 minutes"; other durations as written. */
export function describeTtl(ttl: string): string {
  const match = /^([0-9]+)(ms|s|m|h)$/.exec(ttl);
  if (!match) return ttl;
  const value = Number(match[1]);
  const unit = match[2];
  if (unit === "h" && value % 24 === 0) return plural(value / 24, "day");
  if (unit === "h") return plural(value, "hour");
  if (unit === "m") return plural(value, "minute");
  return ttl;
}

export const shortSha = (sha: string): string => sha.slice(0, 7);
