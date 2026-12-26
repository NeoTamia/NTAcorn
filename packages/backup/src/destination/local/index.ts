import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  AcornError,
  type BackupDestination,
  type BackupDestinationSettings,
  type BackupObject,
} from "@neotamia/ntacorn-contracts";

// Local destination (M5-I): a folder of the node that runs the backup. Objects are written to a
// temporary name then renamed, so a listed object is always complete. Keys never climb out of it.

export type LocalDestinationSettings = Extract<BackupDestinationSettings, { kind: "local" }>;

const PARTIAL = ".partial-";

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    // oxlint-disable-next-line no-await-in-loop -- a depth-first walk of a small tree
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else if (entry.isFile() && !entry.name.includes(PARTIAL)) files.push(path);
  }
  return files;
}

export function createLocalDestination(settings: LocalDestinationSettings): BackupDestination {
  const root = resolve(settings.path);

  function pathOf(key: string): string {
    const path = resolve(root, key);
    if (key === "" || key.includes("\0") || key.includes(PARTIAL) || !path.startsWith(`${root}${sep}`))
      throw new AcornError("VALIDATION_ERROR", "Invalid backup object key");
    return path;
  }

  return {
    kind: "local",

    async put(key, stream) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const partial = `${path}${PARTIAL}${Bun.randomUUIDv7().slice(-12)}`;
      const writer = Bun.file(partial).writer();
      let sizeBytes = 0;
      try {
        for await (const chunk of stream) {
          sizeBytes += chunk.byteLength;
          writer.write(chunk);
          await writer.flush();
        }
        await writer.end();
        await rename(partial, path);
        return { sizeBytes };
      } catch (error) {
        await Promise.resolve(writer.end()).catch(() => undefined);
        await rm(partial, { force: true });
        throw error;
      }
    },

    async *get(key) {
      const file = Bun.file(pathOf(key));
      if (!(await file.exists())) throw new AcornError("NOT_FOUND", "No such backup object");
      yield* file.stream();
    },

    async list(prefix) {
      const objects: BackupObject[] = [];
      for (const path of await walk(root)) {
        const key = relative(root, path).split(sep).join("/");
        if (!key.startsWith(prefix)) continue;
        // oxlint-disable-next-line no-await-in-loop -- one stat per object
        const info = await stat(path);
        objects.push({ key, sizeBytes: info.size, modifiedAt: info.mtime });
      }
      return objects.toSorted((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.key.localeCompare(b.key));
    },

    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
  };
}
