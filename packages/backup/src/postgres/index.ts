import type { BackupSource } from "@neotamia/ntacorn-contracts";
import { notImplemented, type SidecarOptions } from "../support";

// PostgreSQL source (M5-I, NTA-28): `pg_dump --format=custom` by a sidecar of the database's own
// major (`postgres:<major>`) on the resource's network, `pg_restore --clean --if-exists` for the
// restore and the preview seed. The password comes from the resource's secrets, never an argument.

/** Stub until lot AD. */
export function createPostgresSource(_options: SidecarOptions = {}): BackupSource {
  return {
    kind: "postgres",
    // oxlint-disable-next-line require-yield -- a stub generator that fails before its first chunk
    backup: async function* () {
      notImplemented("The postgres backup source");
    },
    restore: async () => notImplemented("The postgres backup source"),
  };
}
