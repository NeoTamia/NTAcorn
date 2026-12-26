import type { AuthzTarget, Capability, Server } from "@neotamia/ntacorn-contracts";
import { resourceSubject, type Catalog, type CatalogEntry } from "~/lib/ops/catalog";

// Commands of the Cmd+K palette (NTA-53): pages, projects, environments, resources and servers to
// go to, and the common actions on a resource (deploy, restart, terminal) the principal may run.
// Pure functions, so the ranking is unit tested apart from the component.

export type CommandGroup = "Actions" | "Pages" | "Projects" | "Environments" | "Resources" | "Servers";

export type ResourceAction = "deploy" | "restart" | "terminal";

export type CommandTarget =
  { kind: "navigate"; to: string } | { kind: "action"; action: ResourceAction; entry: CatalogEntry };

export interface Command {
  id: string;
  group: CommandGroup;
  label: string;
  /** Second line: where it is (project / environment) or what it does. */
  hint?: string | undefined;
  /** Extra words that match (slugs, kinds). */
  keywords: string[];
  target: CommandTarget;
}

export type Can = (action: Capability, subject: AuthzTarget) => boolean;

/** The pages of the app, whatever the catalog holds. */
export const PAGES: readonly { label: string; to: string; keywords: string[] }[] = [
  { label: "Projects", to: "/", keywords: ["home", "dashboard"] },
  { label: "Servers", to: "/servers", keywords: ["nodes", "agents"] },
  { label: "Git", to: "/git", keywords: ["github", "app"] },
  { label: "Repository links", to: "/git/repositories", keywords: ["github", "triggers", "repositories"] },
  { label: "Previews", to: "/previews", keywords: ["pull requests", "pr"] },
  { label: "Users", to: "/users", keywords: ["members", "roles"] },
  { label: "Invitations", to: "/users/invitations", keywords: ["invite"] },
  { label: "API tokens", to: "/users/tokens", keywords: ["tokens", "cli", "pat"] },
  { label: "Settings", to: "/settings", keywords: ["instance", "domain", "sign-up", "2fa"] },
  { label: "Audit log", to: "/settings/audit", keywords: ["audit", "events", "history"] },
  { label: "Notifications", to: "/settings/notifications", keywords: ["apprise", "pushover", "alerts", "channels"] },
  { label: "Backups", to: "/settings/backups", keywords: ["backup", "s3", "restore", "destination"] },
];

const ACTION_LABELS: Record<ResourceAction, string> = {
  deploy: "Deploy",
  restart: "Restart",
  terminal: "Open a terminal in",
};
const ACTION_CAPABILITY: Record<ResourceAction, Capability> = {
  deploy: "deploy",
  restart: "deploy",
  terminal: "terminal",
};

export function buildCommands(input: {
  catalog?: Catalog | undefined;
  servers?: readonly Server[] | undefined;
  can: Can;
}): Command[] {
  const commands: Command[] = PAGES.map(page => ({
    id: `page:${page.to}`,
    group: "Pages",
    label: page.label,
    keywords: page.keywords,
    target: { kind: "navigate", to: page.to },
  }));
  const catalog = input.catalog;
  if (catalog) {
    for (const project of catalog.projects)
      commands.push({
        id: `project:${project.id}`,
        group: "Projects",
        label: project.name,
        hint: project.slug,
        keywords: [project.slug],
        target: { kind: "navigate", to: `/projects/${project.id}` },
      });
    for (const { project, environment } of catalog.environments)
      commands.push({
        id: `environment:${environment.id}`,
        group: "Environments",
        label: environment.name,
        hint: project.name,
        keywords: [environment.slug, project.slug, project.name, environment.kind],
        target: { kind: "navigate", to: `/projects/${project.id}?env=${environment.slug}` },
      });
    for (const entry of catalog.resources) {
      const { project, environment, resource } = entry;
      const where = `${project.name} / ${environment.name}`;
      const keywords = [resource.slug, project.slug, project.name, environment.slug, environment.name];
      commands.push({
        id: `resource:${resource.id}`,
        group: "Resources",
        label: resource.name,
        hint: where,
        keywords,
        target: { kind: "navigate", to: `/resources/${resource.id}` },
      });
      // Actions on a resource being deleted would only be refused.
      if (resource.status === "deleting") continue;
      for (const action of ["deploy", "restart", "terminal"] as const) {
        if (!input.can(ACTION_CAPABILITY[action], resourceSubject(entry))) continue;
        commands.push({
          id: `${action}:${resource.id}`,
          group: "Actions",
          label: `${ACTION_LABELS[action]} ${resource.name}`,
          hint: where,
          keywords: [action, ...keywords],
          target: { kind: "action", action, entry },
        });
      }
    }
  }
  for (const server of input.servers ?? [])
    commands.push({
      id: `server:${server.id}`,
      group: "Servers",
      label: server.name,
      hint: `${server.slug}, ${server.status}`,
      keywords: [server.slug, server.kind, server.status],
      target: { kind: "navigate", to: `/servers/${server.id}` },
    });
  return commands;
}

const normalize = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** 3 for a prefix of the label, 2 for the start of one of its words, 1 for any other match. */
function score(command: Command, tokens: string[]): number {
  const label = normalize(command.label);
  const haystack = normalize([command.label, command.hint ?? "", ...command.keywords].join(" "));
  let total = 0;
  for (const token of tokens) {
    if (!haystack.includes(token)) return 0;
    if (label.startsWith(token)) total += 3;
    else if (label.split(/[\s/._-]+/).some(word => word.startsWith(token))) total += 2;
    else total += 1;
  }
  return total;
}

/**
 * The commands matching every word of `query`, best first, at most `limit`. An empty query keeps
 * the pages and the first actions, so the palette never opens empty. Navigation comes before
 * actions on equal scores: an action is never the accidental first choice.
 */
export function filterCommands(commands: readonly Command[], query: string, limit = 50): Command[] {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return commands.filter(command => command.group === "Pages").slice(0, limit);
  const order = (command: Command) => (command.group === "Actions" ? 1 : 0);
  return commands
    .map((command, index) => ({ command, index, score: score(command, tokens) }))
    .filter(item => item.score > 0)
    .toSorted((a, b) => b.score - a.score || order(a.command) - order(b.command) || a.index - b.index)
    .slice(0, limit)
    .map(item => item.command);
}

/**
 * The matches by group, groups in the order of their best match, so that the list keeps the
 * ranking and the arrow keys walk it from the top.
 */
export function groupCommands(commands: readonly Command[]): { group: CommandGroup; commands: Command[] }[] {
  const sections = new Map<CommandGroup, Command[]>();
  for (const command of commands) {
    const section = sections.get(command.group);
    if (section) section.push(command);
    else sections.set(command.group, [command]);
  }
  return [...sections].map(([group, items]) => ({ group, commands: items }));
}
