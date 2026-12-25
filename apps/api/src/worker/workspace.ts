import { appendFileSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspacePort } from "@neotamia/ntacorn-core";

/** Deployment files under ACORN_STATE_DIR: builds/<id> (checkout) and deployments/<id>/build.log. */
export function createFileWorkspace(stateDir: string): WorkspacePort {
  const workdir = (deploymentId: string) => join(stateDir, "builds", deploymentId);
  return {
    workdir,
    async readPaasYaml(source) {
      const file = Bun.file(join(source.path, "paas.yaml"));
      return (await file.exists()) ? file.text() : null;
    },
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
