import {
  AcornError,
  DATABASE_URL_VARIABLE,
  isExecutableDatabase,
  type ConfigVariable,
  type ResolvedSecret,
  type SecretProvider,
  type SecretRef,
  type SecretResolveContext,
} from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";

// The builtin provider (M5-C, kind `builtin`, SecretRef provider `acorn`): the secret variables
// NTAcorn stores encrypted (Q8). A reference is `<environment|resource>/<owner id>/<key>`, as
// project-config writes it; it only resolves for the environment and the resource being deployed,
// so a variable cannot name another project's secret. The deployment's own variables, loaded when
// it started, win over the database (NTA-44); the provider gives no version, so the snapshot keeps
// an HMAC fingerprint (M5-B).

const REFERENCE = /^(environment|resource)\/([0-9a-f-]{36})\/([A-Za-z_][A-Za-z0-9_]*)$/i;
/** Matches no resource: the database then returns the environment's variables only. */
const NO_RESOURCE = "00000000-0000-0000-0000-000000000000";

type BuiltinRepositories = Pick<Repositories, "variables" | "environments" | "resources">;

const notFound = (key: string): AcornError =>
  new AcornError("SECRET_NOT_FOUND", `Secret variable ${key} is not defined for this deployment`, {
    provider: "builtin",
    key,
  });

export function createBuiltinProvider(repositories: BuiltinRepositories, hasInstanceKey: boolean): SecretProvider {
  /**
   * M5-J (lot AD): the connection URL of a postgres database the deployed resource binds to, in its
   * environment; the binding is what grants it (NTA-83), and only that variable.
   */
  async function boundDatabaseUrl(owner: string, key: string, ctx: SecretResolveContext): Promise<boolean> {
    if (key !== DATABASE_URL_VARIABLE || ctx.resourceId === undefined) return false;
    const [target, deployed] = await Promise.all([
      repositories.resources.findById(owner),
      repositories.resources.findById(ctx.resourceId),
    ]);
    if (!target || !deployed || target.environmentId !== ctx.environmentId || !isExecutableDatabase(target.spec))
      return false;
    return "bindings" in deployed.spec && (deployed.spec.bindings ?? []).some(binding => binding.resourceId === owner);
  }

  /** The owner of a reference must be the deployed environment or resource, or a bound database's URL. */
  async function owns(level: string, owner: string, key: string, ctx: SecretResolveContext): Promise<boolean> {
    if (level === "environment") return owner === ctx.environmentId;
    if (ctx.resourceId !== undefined) return owner === ctx.resourceId || boundDatabaseUrl(owner, key, ctx);
    return (await repositories.resources.findById(owner))?.environmentId === ctx.environmentId;
  }

  async function storedVariables(ctx: SecretResolveContext, resourceId: string): Promise<ConfigVariable[]> {
    const environment = await repositories.environments.findById(ctx.environmentId);
    return repositories.variables.resolve({
      environmentId: ctx.environmentId,
      resourceId,
      preview: environment?.kind === "preview",
    });
  }

  return {
    kind: "builtin",
    async resolve(refs: SecretRef[], ctx) {
      const loaded = new Map<string, Promise<ConfigVariable[]>>();
      const variablesFor = (resourceId: string) => {
        // The deployment's own variables; a bound database's are read from the database.
        if (ctx.variables && (ctx.resourceId === undefined || resourceId === ctx.resourceId))
          return Promise.resolve([...ctx.variables]);
        let pending = loaded.get(resourceId);
        if (!pending) {
          pending = storedVariables(ctx, resourceId);
          loaded.set(resourceId, pending);
        }
        return pending;
      };
      const resolved: ResolvedSecret[] = [];
      for (const ref of refs) {
        const match = REFERENCE.exec(ref.key);
        const [, level, owner, key] = match ?? [];
        // oxlint-disable-next-line no-await-in-loop -- a handful of refs, the variables are cached
        if (!level || !owner || !key || !(await owns(level, owner, key, ctx))) throw notFound(ref.key);
        // oxlint-disable-next-line no-await-in-loop -- one database read per resource at most
        const variables = await variablesFor(level === "resource" ? owner : (ctx.resourceId ?? NO_RESOURCE));
        const variable = variables.find(
          entry => entry.level === level && entry.key === key && entry.isSecret && entry.secretRef === undefined
        );
        if (!variable) throw notFound(key);
        resolved.push({ ref, value: variable.value });
      }
      return resolved;
    },
    async test() {
      return hasInstanceKey
        ? { ok: true, value: undefined }
        : {
            ok: false,
            error: [
              {
                path: "",
                code: "UNSUPPORTED",
                message: "Secret variables need an instance key (ACORN_SECRET_KEY_FILE)",
              },
            ],
          };
    },
  };
}
