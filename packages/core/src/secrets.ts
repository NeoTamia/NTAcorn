import {
  AcornError,
  DATABASE_URL_VARIABLE,
  type DeploymentContext,
  type DeploymentSpec,
} from "@neotamia/ntacorn-contracts";
import { VARIABLE_SECRET_PROVIDER } from "@neotamia/ntacorn-project-config";

/**
 * The spec handed to the agent, with each secret variable (Q8, M4-D) given its value. The
 * configuration engine writes a secret variable as a reference `<level>/<owner>/<key>` of the
 * `acorn` provider, so that the stored snapshot never holds it in clear; the contract resolves it at
 * apply time. The values are the ones the deployment's context loaded (decrypted) when it started,
 * so a variable changed meanwhile waits for the next deployment (NTA-44). A rollback gets the
 * current value of a secret. References of another provider are left to the runtime.
 */
export function materializeVariableSecrets(
  spec: DeploymentSpec,
  context: Pick<DeploymentContext, "variables" | "environment" | "resource" | "linkedResources">
): DeploymentSpec {
  const values = new Map<string, string>();
  for (const variable of context.variables) {
    if (!variable.isSecret) continue;
    const owner = variable.level === "resource" ? context.resource.id : context.environment.id;
    values.set(`${variable.level}/${owner}/${variable.key}`, variable.value);
  }
  // M5-J: a binding to a postgres database references the database's own DATABASE_URL.
  for (const linked of context.linkedResources ?? [])
    if (linked.databaseUrl !== undefined)
      values.set(`resource/${linked.id}/${DATABASE_URL_VARIABLE}`, linked.databaseUrl);
  let changed = false;
  const services = spec.services.map(service => ({
    ...service,
    env: service.env.map(entry => {
      if (!("secretRef" in entry) || entry.secretRef.provider !== VARIABLE_SECRET_PROVIDER) return entry;
      const value = values.get(entry.secretRef.key);
      if (value === undefined)
        throw new AcornError("CONFIG_CONFLICT", `The secret variable ${entry.name} is no longer defined`);
      changed = true;
      return { name: entry.name, value };
    }),
  }));
  // Since M5 (S7) a secret variable is a deployment secret: `env` targets of the `acorn` provider are
  // injected here as well, until lot AA delivers secrets through the agent (M5-A). File targets and
  // other providers are left to the runtime.
  const bridged = new Map<string, string>();
  for (const secret of spec.secrets ?? []) {
    if (secret.target.kind !== "env" || secret.secretRef.provider !== VARIABLE_SECRET_PROVIDER) continue;
    const value = values.get(secret.secretRef.key);
    if (value === undefined)
      throw new AcornError("CONFIG_CONFLICT", `The secret variable ${secret.key} is no longer defined`);
    bridged.set(secret.key, value);
  }
  if (bridged.size === 0) return changed ? { ...spec, services } : spec;
  const target = new Map((spec.secrets ?? []).map(secret => [secret.key, secret.target]));
  return {
    ...spec,
    secrets: (spec.secrets ?? []).filter(secret => !bridged.has(secret.key)),
    services: services.map(service => {
      const keys = (service.secrets ?? []).filter(key => bridged.has(key));
      if (keys.length === 0) return service;
      const env = keys.map(key => {
        const destination = target.get(key);
        return { name: destination?.kind === "env" ? destination.name : key, value: bridged.get(key) ?? "" };
      });
      return {
        ...service,
        env: [...service.env, ...env],
        secrets: (service.secrets ?? []).filter(key => !bridged.has(key)),
      };
    }),
  };
}
