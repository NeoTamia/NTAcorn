import { LOG_RETENTION_DEFAULTS, type LogStore } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../support";

// File logs on the node (M5-E): `<stateDir>/logs/<resourceId>/<deploymentId>/<stream>.log`
// (deploymentLogPath), one JSON LogLine per line, rotated at `maxFileBytes` with `segments` kept,
// and the last `revisions` deployments of each resource kept by `prune`. The agent writes them; the
// API reads them through GET /v1/deployments/:deploymentId/logs.

export interface FileLogStoreOptions {
  /** ACORN_STATE_DIR of the agent (or of the API for the LocalAgent). */
  stateDir: string;
  retention?: Partial<typeof LOG_RETENTION_DEFAULTS> | undefined;
}

/** Stub until lot AB. */
export function createFileLogStore(_options: FileLogStoreOptions): LogStore {
  return {
    append: async () => notImplemented("The file log store"),
    // oxlint-disable-next-line require-yield -- a stub generator that fails before its first line
    read: async function* () {
      notImplemented("The file log store");
    },
    prune: async () => notImplemented("The file log store"),
  };
}
