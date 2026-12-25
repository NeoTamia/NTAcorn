import type { Database } from "@/client";
import { environments, projects, resources } from "@/schema";
import type { ResourceSpec } from "@neotamia/ntacorn-contracts";

export const whoami: ResourceSpec = {
  type: "application",
  source: { kind: "image", image: "traefik/whoami" },
  exposure: { http: { port: 80 } },
};

let counter = 0;

/** Inserts a project, its production environment and one resource. */
export async function seedResource(db: Database, spec: ResourceSpec = whoami) {
  counter += 1;
  const projectId = Bun.randomUUIDv7();
  const environmentId = Bun.randomUUIDv7();
  const resourceId = Bun.randomUUIDv7();
  await db.insert(projects).values({ id: projectId, slug: `shop-${counter}`, name: "Shop" });
  await db
    .insert(environments)
    .values({ id: environmentId, projectId, slug: "production", name: "Production", kind: "permanent" });
  await db.insert(resources).values({ id: resourceId, environmentId, slug: "web", name: "Web", type: spec.type, spec });
  return { projectId, environmentId, resourceId };
}
