import type { BackupSource } from "@neotamia/ntacorn-contracts";
import { notImplemented, type SidecarOptions } from "../support";

// Volume source (M5-I, NTA-34): a pinned busybox sidecar mounts the volume read-only and streams
// `tar -c` on stdout; the restore streams the archive into `tar -x` of a sidecar mounting the target
// volume (a new one for criterion 5 of spec M5 3.5). The stream never touches the node's disk.

/** Stub until lot AD. */
export function createVolumeSource(_options: SidecarOptions = {}): BackupSource {
  return {
    kind: "volume",
    // oxlint-disable-next-line require-yield -- a stub generator that fails before its first chunk
    backup: async function* () {
      notImplemented("The volume backup source");
    },
    restore: async () => notImplemented("The volume backup source"),
  };
}
