import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalDestination } from "@/destination/local";
import { collect } from "@/support";

const root = mkdtempSync(join(tmpdir(), "acorn-backup-local-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function* bytes(text: string): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode(text);
}

describe("local destination (M5-I)", () => {
  const destination = createLocalDestination({ kind: "local", path: root });

  test("put, list oldest first, get and delete", async () => {
    expect(await destination.put("r/p/one.tar", bytes("first"))).toEqual({ sizeBytes: 5 });
    await Bun.sleep(5);
    await destination.put("r/p/two.tar", bytes("second!"));
    await destination.put("other/x.tar", bytes("x"));
    const listed = await destination.list("r/p/");
    expect(listed.map(entry => [entry.key, entry.sizeBytes])).toEqual([
      ["r/p/one.tar", 5],
      ["r/p/two.tar", 7],
    ]);
    expect(new TextDecoder().decode(await collect(destination.get("r/p/two.tar")))).toBe("second!");
    await destination.delete("r/p/one.tar");
    await destination.delete("r/p/one.tar");
    expect((await destination.list("r/")).map(entry => entry.key)).toEqual(["r/p/two.tar"]);
  });

  test("a failed stream leaves no object nor partial file", async () => {
    async function* failing(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array([1, 2, 3]);
      throw new Error("source died");
    }
    await expect(destination.put("r/p/broken.tar", failing())).rejects.toThrow("source died");
    expect(readdirSync(join(root, "r/p"))).toEqual(["two.tar"]);
  });

  test("keys never leave the folder and unknown keys are NOT_FOUND", async () => {
    await expect(destination.put("../escape.tar", bytes("x"))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(collect(destination.get("missing.tar"))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await createLocalDestination({ kind: "local", path: join(root, "absent") }).list("")).toEqual([]);
  });
});
