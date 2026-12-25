import type { ConfigEmitter, EdgeProvider, RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import type { ComposeFile } from "../emitter/types";

// Lot B: Docker RuntimeAdapter (NTA-23, NTA-80). Transport agnostic: the M2 agent reuses it as is.

export interface DockerRuntimeOptions {
  /** Default /var/run/docker.sock. */
  socketPath?: string | undefined;
  edge: EdgeProvider;
  emitter: ConfigEmitter<ComposeFile>;
  instanceId: string;
  /** ACORN_STATE_DIR. */
  stateDir: string;
}

export function createDockerRuntime(options: DockerRuntimeOptions): RuntimeAdapter {
  const notImplemented = (): never => {
    throw new Error("The Docker runtime is not implemented yet (lot B)");
  };
  void options;
  return {
    kind: "docker",
    capabilities: () => ({ strategies: ["recreate"], resourceTypes: ["application", "container"], secrets: false }),
    apply: notImplemented,
    verify: notImplemented,
    status: notImplemented,
    restart: notImplemented,
    stop: notImplemented,
    remove: notImplemented,
    logs: notImplemented,
    reconcile: notImplemented,
  };
}
