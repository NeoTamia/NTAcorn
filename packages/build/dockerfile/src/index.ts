// Public API of @neotamia/ntacorn-build-dockerfile (lot D, NTA-26): BuildKit build of a fetched
// source, tagged acorn.local/<hex(resourceId)>:<hex(deploymentId)> (builtImageTag), never pushed.
import type { Builder } from "@neotamia/ntacorn-contracts";

export interface DockerfileBuilderOptions {
  /** ACORN_STATE_DIR. */
  stateDir: string;
}

export function createDockerfileBuilder(options: DockerfileBuilderOptions): Builder {
  void options;
  return {
    kind: "dockerfile",
    build() {
      throw new Error("The dockerfile builder is not implemented yet (lot D)");
    },
  };
}
