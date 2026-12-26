import { appendFileSync, mkdirSync } from "node:fs";
import { realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { AcornError } from "@neotamia/ntacorn-contracts";
import type { WorkspacePort } from "@neotamia/ntacorn-core";

/** A paas.yaml is a few kilobytes; a bigger file is not read into the control plane's memory. */
const MAX_PAAS_YAML_BYTES = 1024 * 1024;

const invalid = (message: string) => new AcornError("VALIDATION_ERROR", message, { path: "paas.yaml" });

/**
 * The checkout's paas.yaml, null without one. The repository is not trusted (security review L11):
 * a symlink is followed only inside the checkout, so that the control plane never reads, nor tells
 * through a parse error, a file of its own host.
 */
async function readPaasYaml(checkout: string): Promise<string | null> {
  const path = join(checkout, "paas.yaml");
  let target: string;
  try {
    target = await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw invalid("paas.yaml cannot be read");
  }
  const inside = relative(await realpath(checkout), target);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw invalid("paas.yaml links outside the repository");
  const info = await stat(target);
  if (!info.isFile()) throw invalid("paas.yaml is not a file");
  if (info.size > MAX_PAAS_YAML_BYTES) throw invalid("paas.yaml is larger than 1 MiB");
  return Bun.file(target).text();
}

/** Deployment files under ACORN_STATE_DIR: builds/<id> (checkout) and deployments/<id>/build.log. */
export function createFileWorkspace(stateDir: string): WorkspacePort {
  const workdir = (deploymentId: string) => join(stateDir, "builds", deploymentId);
  return {
    workdir,
    readPaasYaml: source => readPaasYaml(source.path),
    buildLog(deploymentId) {
      const directory = join(stateDir, "deployments", deploymentId);
      mkdirSync(directory, { recursive: true });
      const path = join(directory, "build.log");
      return { write: line => appendFileSync(path, line.endsWith("\n") ? line : `${line}\n`) };
    },
    async cleanup(deploymentId) {
      await rm(workdir(deploymentId), { recursive: true, force: true });
    },
  };
}
