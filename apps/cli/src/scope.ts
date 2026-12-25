import { unwrap } from "@neotamia/ntacorn-api-client";
import { stringOption } from "./args";
import type { Context } from "./context";
import { CliError } from "./errors";

// The API addresses everything by id; the CLI takes slugs and resolves them by listing the parent.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

const matches = (item: { id: string; slug: string }, ref: string) => item.slug === ref || item.id === ref;

/** --project, then ACORN_PROJECT; with neither, the only project of the instance. */
export async function resolveProject(context: Context) {
  const wanted = stringOption(context.args.values, "project") ?? context.io.env.ACORN_PROJECT;
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.projects.get());
  if (wanted) {
    const project = items.find(item => matches(item, wanted));
    if (!project) throw new CliError(`Project "${wanted}" not found.`);
    return project;
  }
  if (items.length === 1 && items[0]) return items[0];
  throw new CliError(
    items.length === 0
      ? "No project yet. Run `acorn project create <slug>`."
      : "Several projects exist: pass --project <slug> or set ACORN_PROJECT."
  );
}

/** --env, then ACORN_ENV, then `production`, the environment every project has (I2). */
export async function resolveEnvironment(context: Context) {
  const project = await resolveProject(context);
  const wanted = stringOption(context.args.values, "env") ?? context.io.env.ACORN_ENV ?? "production";
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get());
  const environment = items.find(item => matches(item, wanted));
  if (!environment) throw new CliError(`Environment "${wanted}" not found in project "${project.slug}".`);
  return { project, environment };
}

/** A resource id is used as is; a slug is looked up in the selected environment. */
export async function resolveResource(context: Context, ref: string) {
  const client = await context.client();
  if (isUuid(ref)) return unwrap(client.api.v1.resources({ resourceId: ref }).get());
  const { environment } = await resolveEnvironment(context);
  const { items } = await unwrap(client.api.v1.environments({ environmentId: environment.id }).resources.get());
  const resource = items.find(item => item.slug === ref);
  if (!resource) throw new CliError(`Resource "${ref}" not found in environment "${environment.slug}".`);
  return resource;
}

export function requireDeploymentId(ref: string | undefined): string {
  if (!ref) throw new CliError("Missing <deployment> id.", 2);
  if (!isUuid(ref)) throw new CliError(`"${ref}" is not a deployment id. \`acorn status <resource>\` lists them.`, 2);
  return ref;
}
