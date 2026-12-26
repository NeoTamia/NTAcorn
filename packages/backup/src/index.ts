// Public API of @neotamia/ntacorn-backup (lot AD, spec M5 3.2): the volume and postgres sources,
// the local and S3 destinations, the preview seed (`db-seed` of spec M5 3.1), client-side
// encryption, the cron schedules and the transfer the agents run, one module each.
export { createLocalDestination, type LocalDestinationSettings } from "./destination/local";
export { createS3Destination, type S3DestinationSettings } from "./destination/s3";
export {
  BACKUP_KEY_BYTES,
  createBackupCipher,
  decodeBackupKey,
  encodeBackupKey,
  parseBackupKey,
  sameKey,
  type BackupCipher,
} from "./encryption";
export { createPostgresSource, imageMajor } from "./postgres";
export { nextCronOccurrence, parseCronExpression } from "./schedule";
export { createPreviewSeeder, type PreviewSeederDependencies, type SeedClaim } from "./seed";
export { SIDECAR_LABEL, type SidecarOptions } from "./support";
export {
  createBackupTransferRunner,
  destinationOf,
  type BackupTransferDependencies,
  type BackupTransferRunner,
} from "./transfer";
export { createVolumeSource, subjectVolume } from "./volume";
