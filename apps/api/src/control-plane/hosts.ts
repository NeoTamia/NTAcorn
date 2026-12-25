import { AcornError, LOCAL_SERVER_ID, platformHostname } from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";
import type { Lookups } from "./types";

/**
 * Platform hostname of a resource: the base domain of its environment's server wins over the
 * instance one (M2-F), and a preview takes the instance preview domain when it is set (M3-G).
 */
export async function platformHostOf(
  repositories: Pick<Repositories, "instance" | "servers">,
  find: Pick<Lookups, "environment" | "project">,
  environmentId: string,
  resourceSlug: string
): Promise<string> {
  const environment = await find.environment(environmentId);
  const project = await find.project(environment.projectId);
  const instance = await repositories.instance.get();
  if (!instance) throw new AcornError("INTERNAL_ERROR", "The instance settings are not initialized");
  const server = await repositories.servers.get(environment.serverId ?? LOCAL_SERVER_ID);
  const previewDomain = environment.kind === "preview" ? instance.previewDomain : undefined;
  return platformHostname({
    resource: resourceSlug,
    environment: environment.slug,
    project: project.slug,
    baseDomain: previewDomain ?? server?.baseDomain ?? instance.baseDomain,
  });
}
