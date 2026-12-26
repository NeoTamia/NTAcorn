import { AcornError } from "@neotamia/ntacorn-contracts";

/** Every stub of this package fails the same way until lot AD implements it. */
export function notImplemented(what: string): never {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AD)`);
}

/** How the sources reach Docker on the node: the CLI of the image, like the runtime (M5-I). */
export interface SidecarOptions {
  /** Command prefix of the Docker CLI. Default `["docker"]`. */
  docker?: string[] | undefined;
  /** Sidecar images. Default BACKUP_SIDECAR_IMAGES and `postgres:<major of the database>`. */
  images?: { busybox?: string | undefined; postgres?: ((major: string) => string) | undefined } | undefined;
}
