import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileWorkspace } from "@/worker/workspace";

// The control plane reads paas.yaml from a checkout it does not trust (security review L11): a
// symlink must not make it read a file outside the clone.

const root = await mkdtemp(join(tmpdir(), "acorn-workspace-"));
const workspace = createFileWorkspace(join(root, "state"));
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function checkout(name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  return path;
}

describe("readPaasYaml", () => {
  test("reads the file of the checkout, and null without one", async () => {
    const path = await checkout("plain");
    expect(await workspace.readPaasYaml({ path, commitSha: "a".repeat(40) })).toBeNull();
    await writeFile(join(path, "paas.yaml"), "version: 1\n");
    expect(await workspace.readPaasYaml({ path, commitSha: "a".repeat(40) })).toBe("version: 1\n");
  });

  test("refuses a symlink out of the checkout, and follows one inside it", async () => {
    const secret = join(root, "outside.yaml");
    await writeFile(secret, "secret: outside\n");
    const escaping = await checkout("escaping");
    await symlink(secret, join(escaping, "paas.yaml"));
    await expect(workspace.readPaasYaml({ path: escaping, commitSha: "a".repeat(40) })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    const inside = await checkout("inside");
    await writeFile(join(inside, "deploy.yaml"), "version: 1\n");
    await symlink("deploy.yaml", join(inside, "paas.yaml"));
    expect(await workspace.readPaasYaml({ path: inside, commitSha: "a".repeat(40) })).toBe("version: 1\n");
  });

  test("refuses a file too large to be a configuration", async () => {
    const path = await checkout("large");
    await writeFile(join(path, "paas.yaml"), "#".repeat(2 * 1024 * 1024));
    await expect(workspace.readPaasYaml({ path, commitSha: "a".repeat(40) })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
