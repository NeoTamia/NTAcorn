import { unwrap } from "@neotamia/ntacorn-api-client";
import { stringOption } from "../args";
import type { Command, Context } from "../context";
import { usageError } from "../errors";
import { emit, formatDate, renderTable } from "../output";
import { resolveProject } from "../scope";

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

export const envCreate: Command = {
  name: "env create",
  usage: "acorn env create <slug> [--name <name>] [--project <project>]",
  summary: "Create a permanent environment in the project",
  options: { name: { type: "string" } },
  async run(context) {
    const slug = slugArgument(context, "environment");
    const project = await resolveProject(context);
    const client = await context.client();
    const environment = await unwrap(
      client.api.v1
        .projects({ projectId: project.id })
        .environments.post({ slug, name: stringOption(context.args.values, "name") ?? slug })
    );
    emit(context, environment, () => `Created environment ${environment.slug} in project ${project.slug}.\n`);
  },
};

export const envList: Command = {
  name: "env list",
  usage: "acorn env list [--project <project>]",
  summary: "List the environments of the project",
  async run(context) {
    const project = await resolveProject(context);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.projects({ projectId: project.id }).environments.get());
    emit(context, items, () =>
      renderTable(
        ["SLUG", "NAME", "KIND", "STATUS", "ID"],
        items.map(environment => [
          environment.slug,
          environment.name,
          environment.kind,
          environment.status,
          environment.id,
        ])
      )
    );
  },
};
