import { unwrap } from "@neotamia/ntacorn-api-client";
import { LOCAL_SERVER_ID, LOCAL_SERVER_SLUG, type Server } from "@neotamia/ntacorn-contracts";
import { stringOption } from "./args";
import type { Context } from "./context";
import { CliError } from "./errors";

// The API addresses everything by id; the CLI takes slugs and resolves them by listing the parent.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

const matches = (item: { id: string; slug: string }, ref: string) => item.slug === ref || item.id === ref;

/** `ref` (a positional argument), then --project, then ACORN_PROJECT; else the only project. */
export async function resolveProject(context: Context, ref?: string) {
  const wanted = ref ?? stringOption(context.args.values, "project") ?? context.io.env.ACORN_PROJECT;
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
  return { project, environment: await environmentOf(context, project, wanted) };
}

/** An environment of `project` by slug or id. */
export async function environmentOf(context: Context, project: { id: string; slug: string }, ref: string) {
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get());
  const environment = items.find(item => matches(item, ref));
  if (!environment) throw new CliError(`Environment "${ref}" not found in project "${project.slug}".`);
  return environment;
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

/** Every server of the instance (GET /servers). */
export async function listServers(context: Context): Promise<Server[]> {
  const client = await context.client();
  return (await unwrap(client.api.v1.servers.get())).items;
}

/** A server by slug or id. */
export async function resolveServer(context: Context, ref: string): Promise<Server> {
  const server = (await listServers(context)).find(item => matches(item, ref));
  if (!server) throw new CliError(`Server "${ref}" not found. \`acorn server list\` shows them.`);
  return server;
}

/**
 * The id behind --server. The local server has a fixed id, so `--server local` needs no lookup and
 * keeps working against an API that serves no server route.
 */
export async function resolveServerId(context: Context, ref: string): Promise<string> {
  if (ref === LOCAL_SERVER_SLUG || ref === LOCAL_SERVER_ID) return LOCAL_SERVER_ID;
  return (await resolveServer(context, ref)).id;
}

/**
 * Slug of the server behind each id, for listings. Only remote servers need GET /servers: when it
 * fails, the listing shows their ids rather than failing as a whole.
 */
export async function serverSlugs(context: Context, ids: readonly (string | undefined)[]) {
  const slugs = new Map<string, string>([[LOCAL_SERVER_ID, LOCAL_SERVER_SLUG]]);
  if (ids.some(id => id !== undefined && !slugs.has(id))) {
    const servers = await listServers(context).catch(() => []);
    for (const server of servers) slugs.set(server.id, server.slug);
  }
  // M1 environments carry no serverId: they run on the local server.
  return (id: string | undefined): string => slugs.get(id ?? LOCAL_SERVER_ID) ?? id ?? LOCAL_SERVER_SLUG;
}

export function requireDeploymentId(ref: string | undefined): string {
  if (!ref) throw new CliError("Missing <deployment> id.", 2);
  if (!isUuid(ref)) throw new CliError(`"${ref}" is not a deployment id. \`acorn status <resource>\` lists them.`, 2);
  return ref;
}
