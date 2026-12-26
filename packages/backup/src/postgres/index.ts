import {
  AcornError,
  POSTGRES_DATABASE,
  POSTGRES_PORT,
  POSTGRES_USER,
  type BackupSource,
  type BackupSubject,
} from "@neotamia/ntacorn-contracts";
import { sidecarInput, sidecarOutput, type SidecarOptions } from "../support";

// PostgreSQL source (M5-I, NTA-28): `pg_dump --format=custom` by a sidecar of the database's own
// major on the resource's network, `pg_restore --clean --if-exists` for the restore and the preview
// seed. The password comes from the resource's secrets through the sidecar's environment
// (`--env PGPASSWORD` reads it from the Docker CLI's own), never as an argument.

interface Connection {
  network: string;
  host: string;
  database: string;
  image: string;
  password: string;
}

/** Major of the postgres image a spec runs (`postgres:17.12@sha256:...` gives `17`). */
export function imageMajor(ref: string): string | undefined {
  return /^(?:[^/]+\/)*postgres:(\d+)/.exec(ref)?.[1];
}

function connectionOf(
  subject: BackupSubject,
  options: SidecarOptions,
  code: "BACKUP_FAILED" | "RESTORE_FAILED"
): Connection {
  if (subject.target.kind !== "postgres")
    throw new AcornError("VALIDATION_ERROR", "The postgres source needs a database");
  const service = subject.spec.services[0];
  const networkKey = service?.networks[0]?.key;
  const network = subject.spec.networks.find(entry => entry.key === networkKey)?.name;
  const host = service?.networks[0]?.aliases[0];
  if (!service || !network || !host) throw new AcornError(code, "The database has no network to reach it on");
  if (!subject.password) throw new AcornError(code, "The database password is missing");
  const major = imageMajor(service.image.ref);
  if (!major) throw new AcornError(code, "The resource does not run a postgres image");
  // The database's own image by default: the same major (pg_dump refuses a newer server) and
  // already on the node.
  const own =
    service.image.digest && !service.image.ref.includes("@")
      ? `${service.image.ref}@${service.image.digest}`
      : service.image.ref;
  return {
    network,
    host,
    database: subject.target.database ?? POSTGRES_DATABASE,
    image: options.images?.postgres?.(major) ?? own,
    password: subject.password,
  };
}

const connectionArgs = (connection: Connection) => [
  `--host=${connection.host}`,
  `--port=${POSTGRES_PORT}`,
  `--username=${POSTGRES_USER}`,
  `--dbname=${connection.database}`,
  "--no-password",
];

const sidecarRun = (connection: Connection) => [
  "--network",
  connection.network,
  "--env",
  "PGPASSWORD",
  connection.image,
];

export function createPostgresSource(options: SidecarOptions = {}): BackupSource {
  const command = options.docker ?? ["docker"];
  return {
    kind: "postgres",

    async *backup(subject, ctx) {
      const connection = connectionOf(subject, options, "BACKUP_FAILED");
      ctx.log.write(`Dumping the database ${connection.database} of ${connection.host}`);
      yield* sidecarOutput({
        docker: command,
        run: [...sidecarRun(connection), "pg_dump", "--format=custom", ...connectionArgs(connection)],
        env: { PGPASSWORD: connection.password },
        instanceId: subject.spec.instanceId,
        ctx,
        failure: { code: "BACKUP_FAILED", message: "The database could not be dumped" },
      });
    },

    async restore(subject, stream, ctx) {
      const connection = connectionOf(subject, options, "RESTORE_FAILED");
      ctx.log.write(`Restoring into the database ${connection.database} of ${connection.host}`);
      // The dump replaces the objects it holds; one transaction, so a failure leaves the database as it was.
      await sidecarInput(
        {
          docker: command,
          run: [
            ...sidecarRun(connection),
            "pg_restore",
            "--clean",
            "--if-exists",
            "--no-owner",
            "--single-transaction",
            "--exit-on-error",
            ...connectionArgs(connection),
          ],
          env: { PGPASSWORD: connection.password },
          instanceId: subject.spec.instanceId,
          ctx,
          failure: { code: "RESTORE_FAILED", message: "The dump could not be restored into the database" },
        },
        stream
      );
    },
  };
}
