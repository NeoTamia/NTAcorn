// Public API of @neotamia/ntacorn-backup (lot AD, spec M5 3.2): the volume and postgres sources,
// the local and S3 destinations, the preview seed (`db-seed` of spec M5 3.1) and client-side
// encryption, one subfolder each. Typed stubs until lot AD.
export { createLocalDestination, type LocalDestinationSettings } from "./destination/local";
export { createS3Destination, type S3DestinationSettings } from "./destination/s3";
export { createBackupCipher, type BackupCipher } from "./encryption";
export { createPostgresSource } from "./postgres";
export { createPreviewSeeder, type PreviewSeederDependencies } from "./seed";
export type { SidecarOptions } from "./support";
export { createVolumeSource } from "./volume";
