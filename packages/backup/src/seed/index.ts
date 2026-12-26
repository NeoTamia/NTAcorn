import type { BackupDestination, BackupSource, PreviewSeeder, SeedPolicy } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../support";

// Preview database seed (M5-K, NTA-32), the `db-seed` of spec M5 3.1: the `seed` step of the
// pipeline restores the seed policy's source into the preview's database before its applications
// are first applied. `s3` restores a backup run from its destination; `prod-snapshot` streams a
// pg_dump of the template environment's database straight into pg_restore.

export interface PreviewSeederDependencies {
  /** The seed policy of the preview's project, null without one. */
  policyFor(projectId: string): Promise<SeedPolicy | null>;
  postgres: BackupSource;
  destinationFor(destinationId: string): Promise<BackupDestination>;
}

/** Stub until lot AD. */
export function createPreviewSeeder(_dependencies: PreviewSeederDependencies): PreviewSeeder {
  return { ensureSeeded: async () => notImplemented("The preview seeder") };
}
