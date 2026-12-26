import {
  AcornError,
  BACKUP_SIDECAR_IMAGES,
  LABELS,
  acornLabels,
  volumeName,
  type BackupSource,
  type BackupSubject,
  type DeploymentSpec,
} from "@neotamia/ntacorn-contracts";
import { docker, dockerOrFail, sidecarInput, sidecarOutput, type SidecarOptions } from "../support";

// Volume source (M5-I, NTA-34): a pinned busybox sidecar mounts the volume read-only and streams
// `tar -c` on stdout; the restore streams the archive into `tar -x` of a sidecar mounting the target
// volume (a new one for criterion 5 of spec M5 3.5). The stream never touches the node's disk.

const SOURCE_PATH = "/source";
const TARGET_PATH = "/target";

/** Docker name of the subject's volume: the one of the spec, else the resource's volume of that key. */
export function subjectVolume(subject: BackupSubject): string {
  if (subject.target.kind !== "volume") throw new AcornError("VALIDATION_ERROR", "The volume source needs a volume");
  const key = subject.target.volume;
  return subject.spec.volumes.find(volume => volume.key === key)?.name ?? volumeName(subject.spec.resource.id, key);
}

/**
 * Labels of a volume created by a restore: those of the resource's volumes, so that it is retained
 * and goes with the resource (delete-all), on the server of the resource.
 */
function restoredVolumeLabels(spec: DeploymentSpec): Record<string, string> {
  const serverId = spec.services[0]?.labels[LABELS.server];
  return {
    ...acornLabels({
      instanceId: spec.instanceId,
      kind: "volume",
      projectId: spec.project.id,
      environmentId: spec.environment.id,
      resourceId: spec.resource.id,
      ...(serverId ? { serverId } : {}),
    }),
    [LABELS.volumeRetention]: "retain",
  };
}

export function createVolumeSource(options: SidecarOptions = {}): BackupSource {
  const command = options.docker ?? ["docker"];
  const image = options.images?.busybox ?? BACKUP_SIDECAR_IMAGES.busybox;

  return {
    kind: "volume",

    async *backup(subject, ctx) {
      const volume = subjectVolume(subject);
      // `docker run -v` would create a missing volume: an empty archive must never pass for a backup.
      const exists = await docker(command, ["volume", "inspect", volume], ctx.signal);
      if (exists.exitCode !== 0)
        throw new AcornError(
          "BACKUP_FAILED",
          `The volume ${subject.target.kind === "volume" ? subject.target.volume : ""} does not exist on the node`
        );
      ctx.log.write(`Archiving the volume ${volume}`);
      yield* sidecarOutput({
        docker: command,
        run: [
          "--network",
          "none",
          "--volume",
          `${volume}:${SOURCE_PATH}:ro`,
          image,
          "tar",
          "-C",
          SOURCE_PATH,
          "-cf",
          "-",
          ".",
        ],
        instanceId: subject.spec.instanceId,
        ctx,
        failure: { code: "BACKUP_FAILED", message: "The volume could not be archived" },
      });
    },

    async restore(subject, stream, ctx) {
      const volume = subjectVolume(subject);
      const exists = await docker(command, ["volume", "inspect", volume], ctx.signal);
      if (exists.exitCode !== 0) {
        const labels = Object.entries(restoredVolumeLabels(subject.spec)).flatMap(([key, value]) => [
          "--label",
          `${key}=${value}`,
        ]);
        await dockerOrFail(
          command,
          ["volume", "create", ...labels, volume],
          { code: "RESTORE_FAILED", message: "The target volume could not be created" },
          ctx.signal
        );
        ctx.log.write(`Created the volume ${volume}`);
      }
      ctx.log.write(`Restoring into the volume ${volume}`);
      // The archive replaces the content: what the volume held is removed first.
      await sidecarInput(
        {
          docker: command,
          run: [
            "--network",
            "none",
            "--volume",
            `${volume}:${TARGET_PATH}`,
            image,
            "sh",
            "-c",
            `find ${TARGET_PATH} -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -C ${TARGET_PATH} -xf -`,
          ],
          instanceId: subject.spec.instanceId,
          ctx,
          failure: { code: "RESTORE_FAILED", message: "The archive could not be restored into the volume" },
        },
        stream
      );
    },
  };
}
