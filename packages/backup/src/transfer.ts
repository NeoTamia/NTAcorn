import {
  AcornError,
  validateBackupTransfer,
  type BackupContext,
  type BackupDestination,
  type BackupDestinationSettings,
  type BackupEndpoint,
  type BackupSource,
  type BackupSourceKind,
  type BackupSubject,
  type BackupTransfer,
  type BackupTransferContext,
  type BackupTransferResult,
  type LogSink,
} from "@neotamia/ntacorn-contracts";
import { createLocalDestination } from "./destination/local";
import { createS3Destination } from "./destination/s3";
import { createBackupCipher, decodeBackupKey } from "./encryption";
import { createPostgresSource } from "./postgres";
import type { SidecarOptions } from "./support";
import { createVolumeSource } from "./volume";

// The `backup` operation of the agents (lot AD): what runs on the node for a backup, a restore or a
// preview seed. The LocalAgent and acorn-agent both call it, so a backup behaves the same on every
// server and its bytes only ever travel from the node to the destination.

export type BackupTransferRunner = (
  transfer: BackupTransfer,
  ctx: BackupTransferContext
) => Promise<BackupTransferResult>;

export interface BackupTransferDependencies {
  sources?: Partial<Record<BackupSourceKind, BackupSource>> | undefined;
  /** Default: the local and S3 destinations of this package. */
  destinationFor?: ((settings: BackupDestinationSettings) => BackupDestination) | undefined;
  sidecars?: SidecarOptions | undefined;
}

const LOG_LINE_MAX_LENGTH = 4000;

/** The destination of a settings object: a folder of the node, or an S3 bucket. */
export function destinationOf(settings: BackupDestinationSettings): BackupDestination {
  return settings.kind === "local" ? createLocalDestination(settings) : createS3Destination(settings);
}

/** Counts the bytes that go through. */
async function* counted(stream: AsyncIterable<Uint8Array>, total: { bytes: number }): AsyncGenerator<Uint8Array> {
  for await (const chunk of stream) {
    total.bytes += chunk.byteLength;
    yield chunk;
  }
}

/** Every step of a transfer ends up as a `log` event of the operation, like a build log. */
function logOf(ctx: BackupTransferContext): LogSink {
  return {
    write: line => ctx.emit({ type: "log", message: line.slice(0, LOG_LINE_MAX_LENGTH), data: { step: "backup" } }),
  };
}

const subjectOf = (endpoint: Extract<BackupEndpoint, { kind: "source" }>): BackupSubject => ({
  spec: endpoint.subject.spec,
  target: endpoint.subject.target,
  ...(endpoint.subject.password ? { password: endpoint.subject.password } : {}),
});

export function createBackupTransferRunner(dependencies: BackupTransferDependencies = {}): BackupTransferRunner {
  const sources: Record<BackupSourceKind, BackupSource> = {
    volume: dependencies.sources?.volume ?? createVolumeSource(dependencies.sidecars),
    postgres: dependencies.sources?.postgres ?? createPostgresSource(dependencies.sidecars),
  };
  const destinationFor = dependencies.destinationFor ?? destinationOf;

  return async (transfer, ctx) => {
    const issue = validateBackupTransfer(transfer)[0];
    if (issue) throw new AcornError("VALIDATION_ERROR", issue.message);
    const backupCtx: BackupContext = { signal: ctx.signal, log: logOf(ctx) };
    const cipher = transfer.encryptionKey ? createBackupCipher(decodeBackupKey(transfer.encryptionKey)) : undefined;

    let stream: AsyncIterable<Uint8Array>;
    if (transfer.from.kind === "source") {
      const subject = subjectOf(transfer.from);
      stream = sources[subject.target.kind].backup(subject, backupCtx);
      if (cipher && transfer.to.kind === "object") stream = cipher.encrypt(stream);
    } else {
      stream = destinationFor(transfer.from.object.destination).get(transfer.from.object.key);
      if (cipher) stream = cipher.decrypt(stream);
    }

    if (transfer.to.kind === "object") {
      ctx.emit({ type: "step", message: "Writing the backup to its destination", data: { step: "backup" } });
      return destinationFor(transfer.to.object.destination).put(transfer.to.object.key, stream);
    }
    const subject = subjectOf(transfer.to);
    const total = { bytes: 0 };
    ctx.emit({ type: "step", message: "Restoring", data: { step: "restore" } });
    await sources[subject.target.kind].restore(subject, counted(stream, total), backupCtx);
    return { sizeBytes: total.bytes };
  };
}
