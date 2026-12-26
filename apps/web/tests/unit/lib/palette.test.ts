import { describe, expect, test } from "vitest";
import type { Catalog } from "~/lib/ops/catalog";
import { PAGES, buildCommands, filterCommands, groupCommands, type Can } from "~/lib/ops/palette";
import { environments, ids, project, resources, servers } from "../../fixtures/api";

const production = environments.find(environment => environment.id === ids.production)!;
const catalog: Catalog = {
  projects: [project],
  environments: environments.map(environment => ({ project, environment })),
  resources: resources.map(resource => ({
    project,
    environment: environments.find(environment => environment.id === resource.environmentId) ?? production,
    resource,
  })),
};
const everything: Can = () => true;

describe("palette commands", () => {
  test("pages, projects, environments, resources, servers and resource actions", () => {
    const commands = buildCommands({ catalog, servers, can: everything });
    const groups = new Set(commands.map(command => command.group));
    expect([...groups].toSorted()).toEqual(["Actions", "Environments", "Pages", "Projects", "Resources", "Servers"]);
    expect(commands.filter(command => command.group === "Pages")).toHaveLength(PAGES.length);
    const web = commands.find(command => command.id === `resource:${ids.web}`);
    expect(web).toMatchObject({ label: "Web", hint: "Shop / Production", target: { to: `/resources/${ids.web}` } });
    expect(commands.find(command => command.id === `environment:${ids.staging}`)?.target).toEqual({
      kind: "navigate",
      to: `/projects/${ids.project}?env=staging`,
    });
    expect(commands.filter(command => command.id.endsWith(`:${ids.web}`)).map(command => command.id)).toEqual([
      `resource:${ids.web}`,
      `deploy:${ids.web}`,
      `restart:${ids.web}`,
      `terminal:${ids.web}`,
    ]);
  });

  test("actions follow the rights, with the resource's ABAC attributes", () => {
    const asked: unknown[] = [];
    // A deployer limited to previews: no deploy on production, no terminal anywhere.
    const can: Can = (action, subject) => {
      asked.push({ action, subject });
      return action === "deploy" && typeof subject !== "string" && subject.environment?.kind === "preview";
    };
    const commands = buildCommands({ catalog, servers, can });
    expect(commands.filter(command => command.group === "Actions")).toEqual([]);
    expect(asked).toContainEqual({
      action: "terminal",
      subject: {
        type: "Resource",
        id: ids.web,
        project: { id: ids.project },
        environment: { id: ids.production, kind: "permanent", serverId: production.serverId },
      },
    });
  });

  test("an empty query keeps the pages; every word must match", () => {
    const commands = buildCommands({ catalog, servers, can: everything });
    expect(filterCommands(commands, "").every(command => command.group === "Pages")).toBe(true);
    expect(filterCommands(commands, "orders").map(command => command.label)[0]).toBe("Orders API");
    expect(filterCommands(commands, "node 2").map(command => command.label)).toEqual(["Node 2"]);
    expect(filterCommands(commands, "zzz")).toEqual([]);
  });

  test("navigation ranks before an action of the same score, labels before hints", () => {
    const commands = buildCommands({ catalog, servers, can: everything });
    const web = filterCommands(commands, "web");
    expect(web[0]?.id).toBe(`resource:${ids.web}`);
    const deploy = filterCommands(commands, "deploy web");
    expect(deploy[0]?.id).toBe(`deploy:${ids.web}`);
    // Accents and case do not matter.
    expect(filterCommands(commands, "ÄUDIT")[0]?.label).toBe("Audit log");
  });

  test("groups keep the order of their best match", () => {
    const commands = buildCommands({ catalog, servers, can: everything });
    const sections = groupCommands(filterCommands(commands, "orders"));
    expect(sections[0]?.group).toBe("Resources");
    expect(sections.flatMap(section => section.commands).length).toBe(filterCommands(commands, "orders").length);
  });
});
