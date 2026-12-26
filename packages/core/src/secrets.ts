import { AcornError, type DeploymentContext, type DeploymentSpec } from "@neotamia/ntacorn-contracts";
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
  context: Pick<DeploymentContext, "variables" | "environment" | "resource">
): DeploymentSpec {
  const values = new Map<string, string>();
  for (const variable of context.variables) {
    if (!variable.isSecret) continue;
    const owner = variable.level === "resource" ? context.resource.id : context.environment.id;
    values.set(`${variable.level}/${owner}/${variable.key}`, variable.value);
  }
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
  return changed ? { ...spec, services } : spec;
}
