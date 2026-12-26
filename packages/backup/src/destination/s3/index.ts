import {
  AcornError,
  type BackupDestination,
  type BackupDestinationSettings,
  type BackupObject,
} from "@neotamia/ntacorn-contracts";

// S3 destination (M5-I, NTA-29) on Bun.S3Client: S3-compatible endpoints (S3Mock in the integration
// tests, see `startMinio` of test-utils), path style unless `virtualHostedStyle`, multipart upload
// of the stream (`file.writer()`). Keys are given whole: the caller puts the destination's
// `prefix` in front (backupObjectKey). S3 errors carry request details: only safe messages leave.

export type S3DestinationSettings = Extract<BackupDestinationSettings, { kind: "s3" }>;

/** Multipart part size: the smallest S3 accepts, so a stream is held at most this much in memory. */
const PART_SIZE = 5 * 1024 * 1024;

function s3Failure(error: unknown, code: "BACKUP_FAILED" | "RESTORE_FAILED", what: string): AcornError {
  if (error instanceof AcornError) return error;
  const name = (error as { code?: unknown } | undefined)?.code;
  return new AcornError(
    code,
    `The S3 destination could not ${what}`,
    typeof name === "string" ? { s3Code: name } : undefined
  );
}

export function createS3Destination(settings: S3DestinationSettings): BackupDestination {
  const client = new Bun.S3Client({
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    bucket: settings.bucket,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    region: settings.region ?? "us-east-1",
    virtualHostedStyle: settings.virtualHostedStyle ?? false,
  });

  return {
    kind: "s3",

    async put(key, stream) {
      const file = client.file(key);
      // Opened on the first chunk: a source that fails at once leaves nothing in the bucket.
      let writer: ReturnType<typeof file.writer> | undefined;
      let sizeBytes = 0;
      try {
        for await (const chunk of stream) {
          writer ??= file.writer({ partSize: PART_SIZE, queueSize: 2, retry: 3 });
          sizeBytes += chunk.byteLength;
          // oxlint-disable-next-line no-await-in-loop -- applies the writer's back pressure
          await writer.write(chunk);
        }
        writer ??= file.writer({ partSize: PART_SIZE, queueSize: 2, retry: 3 });
        await writer.end();
        return { sizeBytes };
      } catch (error) {
        if (writer) {
          await Promise.resolve(writer.end(error instanceof Error ? error : new Error("aborted"))).catch(
            () => undefined
          );
          // A writer may still complete what it holds: the key of a failed run must not look valid.
          await client.delete(key).catch(() => undefined);
        }
        throw s3Failure(error, "BACKUP_FAILED", "store the backup");
      }
    },

    async *get(key) {
      const file = client.file(key);
      let exists: boolean;
      try {
        exists = await file.exists();
      } catch (error) {
        throw s3Failure(error, "RESTORE_FAILED", "read the backup");
      }
      if (!exists) throw new AcornError("NOT_FOUND", "No such backup object");
      try {
        yield* file.stream();
      } catch (error) {
        throw s3Failure(error, "RESTORE_FAILED", "read the backup");
      }
    },

    async list(prefix) {
      const objects: BackupObject[] = [];
      let continuationToken: string | undefined;
      try {
        do {
          // oxlint-disable-next-line no-await-in-loop -- pages follow each other
          const page = await client.list({ prefix, ...(continuationToken ? { continuationToken } : {}) });
          for (const entry of page.contents ?? [])
            objects.push({
              key: entry.key,
              sizeBytes: entry.size ?? 0,
              modifiedAt: entry.lastModified ? new Date(entry.lastModified) : new Date(0),
            });
          continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
        } while (continuationToken);
      } catch (error) {
        throw s3Failure(error, "BACKUP_FAILED", "list the backups");
      }
      return objects.toSorted((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.key.localeCompare(b.key));
    },

    async delete(key) {
      try {
        await client.delete(key);
      } catch (error) {
        // S3 answers 204 for an absent key; some servers answer 404.
        if ((error as { code?: unknown } | undefined)?.code === "NoSuchKey") return;
        throw s3Failure(error, "BACKUP_FAILED", "delete a backup");
      }
    },
  };
}
