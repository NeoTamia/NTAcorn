import { unwrap } from "@neotamia/ntacorn-api-client";
import { LOCAL_SERVER_SLUG, type GitInstallation } from "@neotamia/ntacorn-contracts";
import { stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderTable } from "../output";
import { resolveProject, resolveServerId, serverSlugs } from "../scope";

function slugArgument(context: Context, what: string): string {
  const [slug, ...extra] = context.args.positionals;
  if (!slug) throw usageError(`Missing <slug> of the ${what}.`);
  if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
  return slug;
}

export const projectCreate: Command = {
  name: "project create",
  usage: "acorn project create <slug> [--name <name>] [--description <text>]",
  summary: "Create a project and its production environment",
  options: { name: { type: "string" }, description: { type: "string" } },
  async run(context) {
    const slug = slugArgument(context, "project");
    const description = stringOption(context.args.values, "description");
    const client = await context.client();
    const project = await unwrap(
      client.api.v1.projects.post({
        slug,
        name: stringOption(context.args.values, "name") ?? slug,
        ...(description === undefined ? {} : { description }),
      })
    );
    emit(context, project, () => `Created project ${project.slug} (${project.id}) with environment production.\n`);
  },
};

export const projectList: Command = {
  name: "project list",
  usage: "acorn project list",
  summary: "List the projects",
  async run(context) {
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects.get());
    emit(context, items, () =>
      renderTable(
        ["SLUG", "NAME", "STATUS", "CREATED", "ID"],
        items.map(project => [project.slug, project.name, project.status, formatDate(project.createdAt), project.id]),
        "No project yet. Run `acorn project create <slug>`."
      )
    );
  },
};

export const projectUpdate: Command = {
  name: "project update",
  usage:
    "acorn project update [--project <project>] [--name <name>] [--description <text>] [--network-scope environment|project]",
  summary: "Change a project; --network-scope applies to each resource at its next deployment (NTA-80)",
  options: { name: { type: "string" }, description: { type: "string" }, "network-scope": { type: "string" } },
  async run(context) {
    if (context.args.positionals.length > 0) throw usageError(`Unexpected argument: ${context.args.positionals[0]}`);
    const { values } = context.args;
    const scope = stringOption(values, "network-scope");
    if (scope !== undefined && scope !== "environment" && scope !== "project")
      throw usageError("--network-scope must be environment or project.");
    const name = stringOption(values, "name");
    const description = stringOption(values, "description");
    if (scope === undefined && name === undefined && description === undefined)
      throw usageError("Pass at least one of --name, --description and --network-scope.");
    const project = await resolveProject(context);
    const client = await context.client();
    const updated = await unwrap(
      client.api.v1.projects({ projectId: project.id }).patch({
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        // PATCH replaces the defaults object: keep the other inherited settings.
        ...(scope === undefined ? {} : { defaults: { ...project.defaults, network: { scope } } }),
      })
    );
    emit(context, updated, () => {
      const note = scope === undefined ? "" : ` Network scope ${scope}: redeploy the resources to migrate them.`;
      return `Updated project ${updated.slug}.${note}\n`;
    });
  },
};

// Lot J7 (security review M13, NTA-120): the installations of the GitHub App whose repositories the
// project's admins may link. Owners and admins link any repository, and keep this list.

/** The installation named by its GitHub id or its account, among those the App has. */
async function installationArgument(context: Context): Promise<{ id: number; label: string }> {
  const [wanted, ...extra] = context.args.positionals;
  if (!wanted) throw usageError("Missing <installation>: its id or its account, as `acorn git app show` lists them.");
  if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.git.installations.get());
  const found = items.find(
    (item: GitInstallation) =>
      String(item.installationId) === wanted || item.accountLogin.toLowerCase() === wanted.toLowerCase()
  );
  if (found) return { id: found.installationId, label: `${found.accountLogin} (${found.installationId})` };
  // An installation the App lost can still be denied by its id.
  if (/^[1-9]\d{0,15}$/.test(wanted)) return { id: Number(wanted), label: wanted };
  const known = items.map(item => `${item.accountLogin} (${item.installationId})`).join(", ");
  throw new CliError(`No installation "${wanted}". ${known ? `Known: ${known}.` : "Install the App on GitHub first."}`);
}

export const projectInstallationsList: Command = {
  name: "project installations list",
  usage: "acorn project installations list [--project <project>]",
  summary: "List the GitHub App installations the project may link repositories from",
  async run(context) {
    if (context.args.positionals.length > 0) throw usageError(`Unexpected argument: ${context.args.positionals[0]}`);
    const project = await resolveProject(context);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).git.installations.get());
    emit(context, items, () =>
      renderTable(
        ["ACCOUNT", "TYPE", "INSTALLATION", "STATE", "ALLOWED"],
        items.map(item => [
          item.accountLogin,
          item.accountType,
          String(item.installationId),
          item.suspendedAt ? "suspended" : "active",
          formatDate(item.createdAt),
        ]),
        `No installation allowed for ${project.slug}: only owners and admins link its repositories. ` +
          "Allow one with `acorn project installations allow <installation>`."
      )
    );
  },
};

export const projectInstallationsAllow: Command = {
  name: "project installations allow",
  usage: "acorn project installations allow <installation id|account> [--project <project>]",
  summary: "Let the project's admins link repositories of an installation (owners and admins only)",
  async run(context) {
    const installation = await installationArgument(context);
    const project = await resolveProject(context);
    const client = await context.client();
    const allowed = await unwrap(
      client.api.v1
        .projects({ projectId: project.id })
        .git.installations({ installationId: String(installation.id) })
        .put()
    );
    emit(context, allowed, () => `The admins of ${project.slug} may now link repositories of ${installation.label}.\n`);
  },
};

export const projectInstallationsDeny: Command = {
  name: "project installations deny",
  usage: "acorn project installations deny <installation id|account> [--project <project>]",
  summary: "Stop new links to repositories of an installation; existing links stay (owners and admins only)",
  async run(context) {
    const installation = await installationArgument(context);
    const project = await resolveProject(context);
    const client = await context.client();
    const accepted = await unwrap(
      client.api.v1
        .projects({ projectId: project.id })
        .git.installations({ installationId: String(installation.id) })
        .delete()
    );
    emit(
      context,
      accepted,
      () =>
        `The admins of ${project.slug} may no longer link repositories of ${installation.label}; ` +
        "the resources already linked keep their repository.\n"
    );
  },
};

export const envCreate: Command = {
  name: "env create",
  usage: "acorn env create <slug> [--name <name>] [--server <server>] [--project <project>]",
  summary: "Create a permanent environment in the project, on the local server unless --server says otherwise",
  options: { name: { type: "string" }, server: { type: "string" } },
  async run(context) {
    const slug = slugArgument(context, "environment");
    const serverRef = stringOption(context.args.values, "server");
    const project = await resolveProject(context);
    const serverId = serverRef === undefined ? undefined : await resolveServerId(context, serverRef);
    const client = await context.client();
    const environment = await unwrap(
      client.api.v1.projects({ projectId: project.id }).environments.post({
        slug,
        name: stringOption(context.args.values, "name") ?? slug,
        ...(serverId === undefined ? {} : { serverId }),
      })
    );
    emit(
      context,
      environment,
      () =>
        `Created environment ${environment.slug} in project ${project.slug}, ` +
        `on server ${serverRef ?? LOCAL_SERVER_SLUG}.\n`
    );
  },
};

export const envUpdate: Command = {
  name: "env update",
  usage: "acorn env update <slug> [--server <server>] [--name <name>] [--project <project>]",
  summary: "Rename an environment or move it to another server (refused while it has deployments)",
  options: { name: { type: "string" }, server: { type: "string" } },
  async run(context) {
    const slug = slugArgument(context, "environment");
    const name = stringOption(context.args.values, "name");
    const serverRef = stringOption(context.args.values, "server");
    if (name === undefined && serverRef === undefined) throw usageError("Pass at least one of --name and --server.");
    const project = await resolveProject(context);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get());
    const environment = items.find(item => item.slug === slug || item.id === slug);
    if (!environment) throw new CliError(`Environment "${slug}" not found in project "${project.slug}".`);
    const serverId = serverRef === undefined ? undefined : await resolveServerId(context, serverRef);
    const updated = await unwrap(
      client.api.v1.environments({ environmentId: environment.id }).patch({
        ...(name === undefined ? {} : { name }),
        ...(serverId === undefined ? {} : { serverId }),
      })
    );
    emit(context, updated, () =>
      serverRef === undefined
        ? `Updated environment ${updated.slug}.\n`
        : `Moved environment ${updated.slug} to server ${serverRef}; its next deployments run there.\n`
    );
  },
};

export const envList: Command = {
  name: "env list",
  usage: "acorn env list [--project <project>]",
  summary: "List the environments of the project and the server each one deploys to",
  async run(context) {
    const project = await resolveProject(context);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get());
    const server = await serverSlugs(context, context.json ? [] : items.map(item => item.serverId));
    emit(context, items, () =>
      renderTable(
        ["SLUG", "NAME", "KIND", "STATUS", "SERVER", "ID"],
        items.map(environment => [
          environment.slug,
          environment.name,
          environment.kind,
          environment.status,
          server(environment.serverId),
          environment.id,
        ])
      )
    );
  },
};
