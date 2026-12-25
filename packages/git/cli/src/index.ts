// Public API of @neotamia/ntacorn-git-cli (lot D): SourceFetcher on the git CLI (full clone, then
// checkout). https URLs only, file:// behind `allowFileUrls` for tests. Tokens go through the
// environment of the git process, never in a logged URL.
import type { SourceFetcher } from "@neotamia/ntacorn-contracts";

export interface GitCliFetcherOptions {
  /** Test only. */
  allowFileUrls?: boolean | undefined;
  /** Resolves a credentialRef to a token (M1: none). */
  resolveToken?: ((ref: { provider: string; key: string }) => Promise<string>) | undefined;
}

export function createGitCliFetcher(options: GitCliFetcherOptions = {}): SourceFetcher {
  void options;
  return {
    fetch() {
      throw new Error("The git CLI fetcher is not implemented yet (lot D)");
    },
  };
}
