import type { BackupDestination, BackupDestinationSettings } from "@neotamia/ntacorn-contracts";
import { notImplemented } from "../../support";

// S3 destination (M5-I, NTA-29) on Bun.S3Client: S3-compatible endpoints (MinIO in the integration
// tests, see `startMinio` of test-utils), path style unless `virtualHostedStyle`, multipart upload
// of the stream (`file.writer()`), keys under `prefix`.

export type S3DestinationSettings = Extract<BackupDestinationSettings, { kind: "s3" }>;

/** Stub until lot AD. */
export function createS3Destination(_settings: S3DestinationSettings): BackupDestination {
  return {
    kind: "s3",
    put: async () => notImplemented("The S3 backup destination"),
    // oxlint-disable-next-line require-yield -- a stub generator that fails before its first chunk
    get: async function* () {
      notImplemented("The S3 backup destination");
    },
    list: async () => notImplemented("The S3 backup destination"),
    delete: async () => notImplemented("The S3 backup destination"),
  };
}
