import { chmod, mkdir, readdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AcornError,
  SECRET_FILE_MODE,
  SECRETS_TMPFS_ROOT,
  type DeliveredSecret,
  type DeploymentSecretFiles,
} from "@neotamia/ntacorn-contracts";

// The per-deployment tmpfs of secret files (M5-A), on the node that runs the deployment: the agent,
// or the API for the LocalAgent. `<root>/<deploymentId>/<key>`, mode 0400 in a 0700 directory, and a
// `.resource` marker naming the resource, so that the directories of its other deployments are
// removed once it is replaced, and all of them when it is removed. Nothing is written elsewhere:
// `/run` is a tmpfs on systemd hosts, and `isTmpfs` lets the composition root warn when it is not.

/** File of a deployment directory naming its resource; a key never starts with a dot. */
const MARKER = ".resource";
const DIRECTORY_MODE = 0o700;
/** `statfs` type of a tmpfs (linux/magic.h). */
const TMPFS_MAGIC = 0x01_02_19_94;
const DEPLOYMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A key is a variable name (project-config): anything else could escape the directory. */
const KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;

export interface SecretFileStoreOptions {
  /** ACORN_SECRETS_DIR. Default SECRETS_TMPFS_ROOT (`/run/acorn/secrets`). */
  root?: string | undefined;
}

const failure = (message: string): AcornError => new AcornError("RUNTIME_APPLY_FAILED", message);

function checkDeployment(deploymentId: string): void {
  if (!DEPLOYMENT_ID.test(deploymentId)) throw failure("Invalid deployment id for the secrets directory");
}

/** Whether `path` (or its closest existing parent) is on a tmpfs; false when it cannot be told. */
export async function isTmpfs(path: string): Promise<boolean> {
  for (let current = path; ; current = join(current, "..")) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- climbs to the first existing parent
      return (await statfs(current)).type === TMPFS_MAGIC;
    } catch {
      if (current === "/" || current === ".") return false;
    }
  }
}

export function createSecretFileStore(options: SecretFileStoreOptions = {}): DeploymentSecretFiles & {
  readonly root: string;
} {
  const root = options.root ?? SECRETS_TMPFS_ROOT;
  const directoryOf = (deploymentId: string) => join(root, deploymentId);

  async function remove(deploymentId: string): Promise<void> {
    await rm(directoryOf(deploymentId), { recursive: true, force: true });
  }

  /** Deployment directories of the resource, by reading each marker. */
  async function directoriesOf(resourceId: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      return [];
    }
    const owned = await Promise.all(
      entries
        .filter(entry => DEPLOYMENT_ID.test(entry))
        .map(async entry => {
          const marker = await readFile(join(root, entry, MARKER), "utf8").catch(() => undefined);
          return marker?.trim() === resourceId ? entry : undefined;
        })
    );
    return owned.filter((entry): entry is string => entry !== undefined);
  }

  return {
    root,
    async write(target, secrets: readonly DeliveredSecret[]) {
      checkDeployment(target.deploymentId);
      for (const secret of secrets)
        if (!KEY.test(secret.key)) throw failure("A secret key cannot name a file of the secrets directory");
      const directory = directoryOf(target.deploymentId);
      try {
        await mkdir(root, { recursive: true, mode: DIRECTORY_MODE });
        // Written again as a whole: a retried apply of the same deployment gets exactly its secrets.
        await remove(target.deploymentId);
        await mkdir(directory, { mode: DIRECTORY_MODE });
        await chmod(directory, DIRECTORY_MODE);
        await writeFile(join(directory, MARKER), target.resourceId, { mode: SECRET_FILE_MODE, flag: "wx" });
        const files: Record<string, string> = {};
        for (const secret of secrets) {
          const path = join(directory, secret.key);
          // oxlint-disable-next-line no-await-in-loop -- a handful of small files
          await writeFile(path, secret.value, { mode: SECRET_FILE_MODE, flag: "wx" });
          files[secret.key] = path;
        }
        return files;
      } catch (error) {
        await remove(target.deploymentId).catch(() => undefined);
        if (error instanceof AcornError) throw error;
        // The cause may name the path, never a value: still kept out of the stored message.
        throw failure("The secrets directory of the deployment could not be written");
      }
    },
    async read(deploymentId) {
      if (!DEPLOYMENT_ID.test(deploymentId)) return null;
      const directory = directoryOf(deploymentId);
      let entries: string[];
      try {
        entries = await readdir(directory);
      } catch {
        return null;
      }
      const keys = entries.filter(entry => entry !== MARKER && KEY.test(entry)).toSorted();
      return Promise.all(keys.map(async key => ({ key, value: await readFile(join(directory, key), "utf8") })));
    },
    async retain(resourceId, deploymentId) {
      const others = (await directoriesOf(resourceId)).filter(entry => entry !== deploymentId);
      await Promise.all(others.map(remove));
      return others;
    },
    async removeResource(resourceId) {
      const owned = await directoriesOf(resourceId);
      await Promise.all(owned.map(remove));
      return owned;
    },
  };
}
