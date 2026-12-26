import type { BackupDestination, BackupDestinationSettings } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../../support";

// Local destination (M5-I): a folder of the node that runs the backup. Objects are written to a
// temporary name then renamed, so a listed object is always complete. Keys never climb out of it.

export type LocalDestinationSettings = Extract<BackupDestinationSettings, { kind: "local" }>;

/** Stub until lot AD. */
export function createLocalDestination(_settings: LocalDestinationSettings): BackupDestination {
  return {
    kind: "local",
    put: async () => notImplemented("The local backup destination"),
    // oxlint-disable-next-line require-yield -- a stub generator that fails before its first chunk
    get: async function* () {
      notImplemented("The local backup destination");
    },
    list: async () => notImplemented("The local backup destination"),
    delete: async () => notImplemented("The local backup destination"),
  };
}
