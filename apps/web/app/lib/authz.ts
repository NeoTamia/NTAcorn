import type { AuthzSubject, Environment, SubjectType } from "@neotamia/ntacorn-contracts";

// Subjects handed to useCan (spec M4 2): with the project and environment attributes the ABAC
// conditions read (`environment.kind`, `environment.serverId`), so that a deployer limited to
// previews sees no deploy button on production.

export function environmentAttributes(
  environment: Environment | undefined
): Pick<AuthzSubject, "project" | "environment"> {
  if (!environment) return {};
  return {
    project: { id: environment.projectId },
    environment: {
      id: environment.id,
      kind: environment.kind,
      ...(environment.serverId ? { serverId: environment.serverId } : {}),
    },
  };
}

/** A subject below an environment: the environment itself, a resource, its variables or domains. */
export function subjectIn(type: SubjectType, environment: Environment | undefined, id?: string): AuthzSubject {
  return { type, ...(id ? { id } : {}), ...environmentAttributes(environment) };
}

export function projectSubject(type: SubjectType, projectId: string, id?: string): AuthzSubject {
  return { type, ...(id ? { id } : {}), project: { id: projectId } };
}
