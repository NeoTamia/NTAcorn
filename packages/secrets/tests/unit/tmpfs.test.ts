import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretFileStore, isTmpfs } from "@/tmpfs";
import { rejection } from "./support";

const root = join(mkdtempSync(join(tmpdir(), "acorn-secrets-")), "secrets");
afterAll(() => rmSync(join(root, ".."), { recursive: true, force: true }));
const store = createSecretFileStore({ root });
const id = () => crypto.randomUUID();

describe("createSecretFileStore (M5-A)", () => {
  test("writes one 0400 file per secret in a 0700 directory per deployment, and reads them back", async () => {
    const deploymentId = id();
    const files = await store.write({ deploymentId, resourceId: "r-1" }, [
      { key: "API_KEY", value: "file-value-1" },
      { key: "DB_PASSWORD", value: "file-value-2" },
    ]);
    expect(files).toEqual({
      API_KEY: join(root, deploymentId, "API_KEY"),
      DB_PASSWORD: join(root, deploymentId, "DB_PASSWORD"),
    });
    expect(statSync(files.API_KEY as string).mode & 0o777).toBe(0o400);
    expect(statSync(join(root, deploymentId)).mode & 0o777).toBe(0o700);
    expect(await store.read(deploymentId)).toEqual([
      { key: "API_KEY", value: "file-value-1" },
      { key: "DB_PASSWORD", value: "file-value-2" },
    ]);
    // A retried apply writes the deployment again, as a whole.
    await store.write({ deploymentId, resourceId: "r-1" }, [{ key: "API_KEY", value: "file-value-3" }]);
    expect(await store.read(deploymentId)).toEqual([{ key: "API_KEY", value: "file-value-3" }]);
  });

  test("keeps only the current deployment of a resource, and removes all of them with the resource", async () => {
    const [first, second, other] = [id(), id(), id()];
    await store.write({ deploymentId: first, resourceId: "r-2" }, [{ key: "K", value: "one" }]);
    await store.write({ deploymentId: second, resourceId: "r-2" }, [{ key: "K", value: "two" }]);
    await store.write({ deploymentId: other, resourceId: "r-3" }, [{ key: "K", value: "three" }]);
    expect(await store.retain("r-2", second)).toEqual([first]);
    expect(await store.read(first)).toBeNull();
    expect(await store.read(second)).not.toBeNull();
    expect(await store.removeResource("r-2")).toEqual([second]);
    expect(await store.read(second)).toBeNull();
    expect(await store.read(other)).toEqual([{ key: "K", value: "three" }]);
  });

  test("refuses keys and ids that would leave the directory", async () => {
    expect((await rejection(store.write({ deploymentId: "../x", resourceId: "r" }, []))).code).toBe(
      "RUNTIME_APPLY_FAILED"
    );
    expect(
      (await rejection(store.write({ deploymentId: id(), resourceId: "r" }, [{ key: "../escape", value: "v" }]))).code
    ).toBe("RUNTIME_APPLY_FAILED");
    expect(await store.read("../etc")).toBeNull();
  });

  test("tells a tmpfs from a disk", async () => {
    expect(await isTmpfs("/dev/shm")).toBe(true);
    expect(typeof (await isTmpfs(root))).toBe("boolean");
  });
});
