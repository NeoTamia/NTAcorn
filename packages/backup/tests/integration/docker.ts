import {
  BACKUP_SIDECAR_IMAGES,
  LABELS,
  POSTGRES_DATA_PATH,
  POSTGRES_IMAGES,
  POSTGRES_PGDATA,
  acornLabels,
  runtimeProjectName,
  volumeName,
  type DeploymentSpec,
} from "@neotamia/ntacorn-contracts";

// Docker helpers of the backup integration tests. Docker is shared with other projects: every
// object carries TEST_LABEL with this run's id, and `cleanup` removes only those.

export const TEST_LABEL = "re.neotamia.acorn.test.lotad";
export const RUN_ID = crypto.randomUUID().slice(0, 8);
export const INSTANCE_ID = crypto.randomUUID();
export const POSTGRES_IMAGE = POSTGRES_IMAGES["18"] as string;
const HEALTH = [
  "--health-cmd",
  "pg_isready --username=postgres --quiet",
  "--health-interval",
  "1s",
  "--health-retries",
  "60",
];

export async function docker(args: string[], stdin?: string): Promise<string> {
  const child = Bun.spawn(["docker", ...args], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

const label = ["--label", `${TEST_LABEL}=${RUN_ID}`];

/** A resource of a project's environment, as derived for a volume or a postgres database. */
export function specOf(input: {
  resourceId?: string;
  slug: string;
  environment?: string;
  network?: string;
  image?: string;
  volumes?: string[];
}): DeploymentSpec {
  const resourceId = input.resourceId ?? crypto.randomUUID();
  const environment = input.environment ?? "production";
  const ids = { projectId: crypto.randomUUID(), environmentId: crypto.randomUUID(), resourceId };
  const network = input.network ?? `acorn-test-${RUN_ID}`;
  return {
    schemaVersion: 1,
    instanceId: INSTANCE_ID,
    deploymentId: crypto.randomUUID(),
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: environment, kind: "permanent" },
    resource: { id: resourceId, slug: input.slug, type: "database" },
    strategy: "recreate",
    runtimeProject: runtimeProjectName(resourceId),
    services: [
      {
        key: input.slug,
        image: { ref: input.image ?? POSTGRES_IMAGE },
        env: [],
        ports: [],
        networks: [{ key: "app", aliases: [`${input.slug}.${environment}`, input.slug] }],
        volumes: (input.volumes ?? []).map(key => ({ key, mountPath: POSTGRES_DATA_PATH })),
        secrets: [],
        restart: "unless-stopped",
        labels: {},
      },
    ],
    networks: [{ key: "app", name: network, scope: "environment", labels: {} }],
    volumes: (input.volumes ?? []).map(key => ({
      key,
      name: volumeName(resourceId, key),
      retention: "retain",
      labels: {
        ...acornLabels({ instanceId: INSTANCE_ID, kind: "volume", ...ids }),
        [LABELS.volumeRetention]: "retain",
      },
    })),
    secrets: [],
  };
}

export async function createNetwork(name: string): Promise<void> {
  await docker(["network", "create", ...label, name]);
}

/** A labelled volume holding a few files, written by busybox. */
export async function createVolume(name: string, script: string): Promise<void> {
  await docker(["volume", "create", ...label, name]);
  await docker([
    "run",
    "--rm",
    ...label,
    "-v",
    `${name}:/data`,
    BACKUP_SIDECAR_IMAGES.busybox,
    "sh",
    "-c",
    `cd /data && ${script}`,
  ]);
}

/** Sorted SHA-256 of every file of a volume, and the list of its entries. */
export async function volumeDigest(name: string): Promise<string> {
  return docker([
    "run",
    "--rm",
    ...label,
    "-v",
    `${name}:/data:ro`,
    BACKUP_SIDECAR_IMAGES.busybox,
    "sh",
    "-c",
    "cd /data && find . | sort && find . -type f | sort | xargs sha256sum",
  ]);
}

/**
 * A postgres container as the derived spec runs it (M5-J): the image, PGDATA below the retained
 * volume, the `pg_isready` health check, on the network with the resource's aliases. Waits healthy.
 */
export async function startPostgres(spec: DeploymentSpec, password: string): Promise<string> {
  const service = spec.services[0];
  const volume = spec.volumes[0];
  if (!service || !volume) throw new Error("A postgres spec has a service and a volume");
  const name = `acorn-test-${RUN_ID}-${service.key}-${spec.environment.slug}`;
  await docker(["volume", "create", ...label, volume.name]);
  await docker([
    "run",
    "--detach",
    ...label,
    "--name",
    name,
    "--network",
    spec.networks[0]?.name ?? "",
    ...(service.networks[0]?.aliases ?? []).flatMap(alias => ["--network-alias", alias]),
    "--env",
    `PGDATA=${POSTGRES_PGDATA}`,
    "--env",
    `POSTGRES_PASSWORD=${password}`,
    "--volume",
    `${volume.name}:${POSTGRES_DATA_PATH}`,
    ...HEALTH,
    service.image.ref,
  ]);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const health = await docker(["inspect", "--format", "{{.State.Health.Status}}", name]);
    if (health === "healthy") return name;
    await Bun.sleep(500);
  }
  throw new Error(`${name} did not become healthy`);
}

/** Runs SQL in a database container through its local socket. */
export async function psql(container: string, sql: string): Promise<string> {
  return docker(
    ["exec", "-i", container, "psql", "--username=postgres", "--tuples-only", "--no-align", "--quiet"],
    sql
  );
}

/** Removes every container, volume and network of this run. */
export async function cleanup(): Promise<void> {
  const filter = ["--filter", `label=${TEST_LABEL}=${RUN_ID}`];
  const containers = (await docker(["ps", "-aq", ...filter]).catch(() => "")).split("\n").filter(Boolean);
  if (containers.length > 0) await docker(["rm", "--force", "--volumes", ...containers]).catch(() => undefined);
  // Volumes a restore created carry the labels of this run's (random) instance instead.
  const restored = ["--filter", `label=${LABELS.instance}=${INSTANCE_ID}`];
  const volumes = [
    ...(await docker(["volume", "ls", "-q", ...filter]).catch(() => "")).split("\n"),
    ...(await docker(["volume", "ls", "-q", ...restored]).catch(() => "")).split("\n"),
  ].filter(Boolean);
  if (volumes.length > 0) await docker(["volume", "rm", "--force", ...volumes]).catch(() => undefined);
  const networks = (await docker(["network", "ls", "-q", ...filter]).catch(() => "")).split("\n").filter(Boolean);
  if (networks.length > 0) await docker(["network", "rm", ...networks]).catch(() => undefined);
}
