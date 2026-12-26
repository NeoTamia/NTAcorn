import { readFile } from "node:fs/promises";
import { unwrap } from "@neotamia/ntacorn-api-client";
import {
  isExecutableDatabase,
  validateCronExpression,
  type BackupDestinationConfig,
  type BackupDestinationSettings,
  type BackupPolicy,
  type BackupRetention,
  type BackupTarget,
  type CreateBackupPolicy,
  type PutSeedPolicy,
  type SeedPolicy,
  type SeedSource,
  type UpdateBackupPolicy,
} from "@neotamia/ntacorn-contracts";
import {
  booleanOption,
  integerOption,
  positionalArguments,
  stringOption,
  type OptionSpecs,
  type OptionValues,
} from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { isUuid, resolveProject, resolveResource } from "../scope";

// Backup destinations and policies (lot AD, M5-I) and the seed of preview databases (M5-K) from the
// command line (NTA-104); `acorn backup run|list|restore` (backups.ts) drive them. An S3 secret key
// is read from a file, never from an argument (shell history, `ps`); the API stores it encrypted
// and never returns it.

/** The schedule of a new policy, as the web UI proposes it: every day at 03:00 UTC. */
export const DEFAULT_BACKUP_SCHEDULE = "0 3 * * *";
/** The retention of a new policy without --keep nor --max-age, as the web UI proposes it. */
export const DEFAULT_BACKUP_KEEP = 7;

function exclusive(values: OptionValues, on: string, off: string): boolean | undefined {
  if (booleanOption(values, on) && booleanOption(values, off)) throw usageError(`Pass --${on} or --${off}, not both.`);
  return booleanOption(values, on) ? true : booleanOption(values, off) ? false : undefined;
}

/** A Duration of the contracts (`720h`, `90m`), or whole days (`30d`), which the API takes in hours. */
export function parseDuration(flag: string, text: string): string {
  const days = /^([1-9][0-9]{0,4})d$/.exec(text);
  if (days) return `${Number(days[1]) * 24}h`;
  if (/^[1-9][0-9]*(ms|s|m|h)$/.test(text)) return text;
  throw usageError(`--${flag} expects a duration such as 30d, 720h or 90m, got "${text}".`);
}

function parseSchedule(text: string): string {
  const issue = validateCronExpression(text)[0];
  if (issue) throw usageError(`--schedule expects a five-field cron expression in UTC: ${issue.message}.`);
  return text;
}

async function readSecretKey(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new CliError(`Cannot read the S3 secret key file ${path}.`);
  }
  const key = text.trim();
  if (!key) throw new CliError(`The S3 secret key file ${path} is empty.`);
  return key;
}

// --- Destinations ---------------------------------------------------------------------------------

const SETTINGS_OPTIONS = {
  local: { type: "string" },
  s3: { type: "string" },
  endpoint: { type: "string" },
  region: { type: "string" },
  prefix: { type: "string" },
  "access-key-id": { type: "string" },
  "secret-key-file": { type: "string" },
  "virtual-hosted": { type: "boolean" },
} as const satisfies OptionSpecs;

const SETTINGS_FLAGS = Object.keys(SETTINGS_OPTIONS);
const S3_FLAGS = SETTINGS_FLAGS.filter(flag => flag !== "local" && flag !== "s3");

/** `--local <path>`, or `--s3 <bucket>` and its credentials: a whole new set of settings. */
async function settingsOf(values: OptionValues): Promise<BackupDestinationSettings> {
  const local = stringOption(values, "local");
  const bucket = stringOption(values, "s3");
  if ((local === undefined) === (bucket === undefined)) throw usageError("Pass exactly one of --local and --s3.");
  if (local !== undefined) {
    const extra = S3_FLAGS.find(flag => values[flag] !== undefined);
    if (extra) throw usageError(`--${extra} only applies to --s3.`);
    if (!local.startsWith("/")) throw usageError("--local takes an absolute folder of the node.");
    return { kind: "local", path: local };
  }
  const accessKeyId = stringOption(values, "access-key-id");
  const secretKeyFile = stringOption(values, "secret-key-file");
  if (!accessKeyId || !secretKeyFile)
    throw usageError("An S3 destination needs --access-key-id and --secret-key-file.");
  const endpoint = stringOption(values, "endpoint");
  if (endpoint !== undefined && !/^https?:\/\//.test(endpoint)) throw usageError("--endpoint takes an http(s) URL.");
  const region = stringOption(values, "region");
  const prefix = stringOption(values, "prefix");
  return {
    kind: "s3",
    bucket: bucket as string,
    accessKeyId,
    secretAccessKey: await readSecretKey(secretKeyFile),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(region === undefined ? {} : { region }),
    ...(prefix === undefined ? {} : { prefix: prefix.replace(/^\/+/, "") }),
    ...(booleanOption(values, "virtual-hosted") ? { virtualHostedStyle: true } : {}),
  };
}

async function listDestinations(context: Context): Promise<BackupDestinationConfig[]> {
  const client = await context.client();
  return (await unwrap(client.api.v1["backup-destinations"].get())).items;
}

/** A destination by id or name. */
async function resolveDestination(context: Context, ref: string): Promise<BackupDestinationConfig> {
  const destination = (await listDestinations(context)).find(item => item.id === ref || item.name === ref);
  if (!destination) throw new CliError(`Backup destination "${ref}" not found. Run \`acorn backup destination list\`.`);
  return destination;
}

function describeDestination(destination: BackupDestinationConfig): string {
  return renderFields([
    ["Name", destination.name],
    ["ID", destination.id],
    ["Kind", destination.kind],
    ["Location", destination.location],
    ["Created", formatDate(destination.createdAt)],
    ["Updated", formatDate(destination.updatedAt)],
  ]);
}

export const backupDestinationList: Command = {
  name: "backup destination list",
  usage: "acorn backup destination list",
  summary: "List the backup destinations of the organization, without their credentials",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const destinations = await listDestinations(context);
    emit(context, destinations, () =>
      renderTable(
        ["NAME", "KIND", "LOCATION", "ID"],
        destinations.map(destination => [destination.name, destination.kind, destination.location, destination.id]),
        "No backup destination. Add one with `acorn backup destination add <name> --local <path> | --s3 <bucket> ...`."
      )
    );
  },
};

const DESTINATION_USAGE =
  "(--local <path> | --s3 <bucket> --access-key-id <id> --secret-key-file <file> " +
  "[--endpoint <url>] [--region <region>] [--prefix <prefix>] [--virtual-hosted])";

export const backupDestinationAdd: Command = {
  name: "backup destination add",
  usage: `acorn backup destination add <name> ${DESTINATION_USAGE}`,
  summary: "Add a folder of the node or an S3 bucket as a backup destination; the S3 secret key is read from a file",
  options: SETTINGS_OPTIONS,
  async run(context) {
    const [name] = positionalArguments(context.args.positionals, ["name"]);
    const settings = await settingsOf(context.args.values);
    const client = await context.client();
    const destination = await unwrap(client.api.v1["backup-destinations"].post({ name, settings }));
    emit(
      context,
      destination,
      () =>
        `Added ${destination.kind} backup destination ${destination.name} (${destination.id}): ${destination.location}.\n`
    );
  },
};

export const backupDestinationShow: Command = {
  name: "backup destination show",
  usage: "acorn backup destination show <destination>",
  summary: "Show a backup destination, without its credentials",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["destination"]);
    const found = await resolveDestination(context, ref);
    const client = await context.client();
    const destination = await unwrap(client.api.v1["backup-destinations"]({ destinationId: found.id }).get());
    emit(context, destination, () => describeDestination(destination));
  },
};

export const backupDestinationUpdate: Command = {
  name: "backup destination update",
  usage: `acorn backup destination update <destination> [--name <name>] [${DESTINATION_USAGE}]`,
  summary: "Rename a backup destination, or replace its settings as a whole (same kind)",
  options: { name: { type: "string" }, ...SETTINGS_OPTIONS },
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["destination"]);
    const values = context.args.values;
    const name = stringOption(values, "name");
    const changesSettings = SETTINGS_FLAGS.some(flag => values[flag] !== undefined && values[flag] !== false);
    if (name === undefined && !changesSettings) throw usageError("Pass --name or new settings.");
    const found = await resolveDestination(context, ref);
    // The API keeps the stored credentials only when the settings are left out: new settings carry them all.
    const settings = changesSettings ? await settingsOf(values) : undefined;
    if (settings && settings.kind !== found.kind)
      throw usageError(`${found.name} is a ${found.kind} destination: its settings stay ${found.kind}.`);
    const client = await context.client();
    const destination = await unwrap(
      client.api.v1["backup-destinations"]({ destinationId: found.id }).patch({
        ...(name === undefined ? {} : { name }),
        ...(settings === undefined ? {} : { settings }),
      })
    );
    emit(
      context,
      destination,
      () => `Updated backup destination ${destination.name}:\n${describeDestination(destination)}`
    );
  },
};

export const backupDestinationRemove: Command = {
  name: "backup destination remove",
  usage: "acorn backup destination remove <destination>",
  summary: "Remove a backup destination no policy uses; the backups it holds stay where they are",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["destination"]);
    const destination = await resolveDestination(context, ref);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1["backup-destinations"]({ destinationId: destination.id }).delete());
    emit(context, { destination, accepted }, () => `Removed backup destination ${destination.name}.\n`);
  },
};

// --- Policies -------------------------------------------------------------------------------------

export const describeSource = (source: BackupTarget): string =>
  source.kind === "volume" ? `volume ${source.volume}` : `postgres ${source.database ?? "postgres"}`;

function retentionOf(values: OptionValues, current?: BackupRetention): BackupRetention | undefined {
  const count = integerOption(values, "keep", 1, 1000);
  const maxAgeText = stringOption(values, "max-age");
  if (count === undefined && maxAgeText === undefined) return undefined;
  const maxAge = maxAgeText === undefined ? current?.maxAge : parseDuration("max-age", maxAgeText);
  return {
    ...(count === undefined ? (current?.count === undefined ? {} : { count: current.count }) : { count }),
    ...(maxAge === undefined ? {} : { maxAge }),
  };
}

const describeRetention = (retention: BackupRetention) =>
  [
    retention.count === undefined ? "" : `${retention.count} runs`,
    retention.maxAge === undefined ? "" : `younger than ${retention.maxAge}`,
  ]
    .filter(Boolean)
    .join(", ");

function describeBackupPolicy(policy: BackupPolicy, destination?: BackupDestinationConfig): string {
  return renderFields([
    ["Policy", policy.id],
    ["Source", describeSource(policy.source)],
    ["Destination", destination ? `${destination.name} (${destination.location})` : policy.destinationId],
    ["Schedule", `${policy.schedule} (UTC)${policy.enabled ? "" : ", disabled"}`],
    ["Keeps", describeRetention(policy.retention)],
    ["Encrypted", policy.encrypt ? "yes, with the backup key" : "no"],
    ["Before deployments", policy.preDeploy ? "yes, of production" : "no"],
    ["Next run", formatDate(policy.nextRunAt)],
  ]);
}

const POLICY_OPTIONS = {
  destination: { type: "string" },
  schedule: { type: "string" },
  keep: { type: "string" },
  "max-age": { type: "string" },
  encrypt: { type: "boolean" },
  "no-encrypt": { type: "boolean" },
  "pre-deploy": { type: "boolean" },
  "no-pre-deploy": { type: "boolean" },
} as const satisfies OptionSpecs;

export const backupPolicyList: Command = {
  name: "backup policy list",
  usage: "acorn backup policy list <resource>",
  summary: "List the backup policies of a resource: source, destination, schedule and retention",
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id })["backup-policies"].get());
    const destinations = new Map((await listDestinations(context)).map(item => [item.id, item.name]));
    emit(context, items, () =>
      renderTable(
        ["POLICY", "SOURCE", "DESTINATION", "SCHEDULE", "KEEPS", "ENCRYPTED", "BEFORE DEPLOY", "NEXT RUN"],
        items.map(policy => [
          policy.id,
          describeSource(policy.source),
          destinations.get(policy.destinationId) ?? policy.destinationId,
          policy.enabled ? policy.schedule : `${policy.schedule} (disabled)`,
          describeRetention(policy.retention),
          policy.encrypt ? "yes" : "no",
          policy.preDeploy ? "yes" : "no",
          formatDate(policy.nextRunAt),
        ]),
        `${resource.slug} has no backup policy. Add one with \`acorn backup policy add ${resource.slug} --destination <destination>\`.`
      )
    );
  },
};

export const backupPolicyAdd: Command = {
  name: "backup policy add",
  usage:
    "acorn backup policy add <resource> --destination <destination> [--postgres [--database <name>] | --volume <key>] " +
    `[--schedule "<cron>"] [--keep <n>] [--max-age <duration>] [--encrypt] [--pre-deploy] [--disabled]`,
  summary:
    `Back up a database (pg_dump) or a volume (tar) on a cron schedule in UTC (default "${DEFAULT_BACKUP_SCHEDULE}"), ` +
    `keeping the last ${DEFAULT_BACKUP_KEEP} runs unless --keep or --max-age says otherwise`,
  options: {
    ...POLICY_OPTIONS,
    postgres: { type: "boolean" },
    database: { type: "string" },
    volume: { type: "string" },
    disabled: { type: "boolean" },
  },
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const values = context.args.values;
    const destinationRef = stringOption(values, "destination");
    if (!destinationRef) throw usageError("Pass --destination <destination> (see `acorn backup destination list`).");
    for (const flag of ["no-encrypt", "no-pre-deploy"])
      if (booleanOption(values, flag)) throw usageError(`--${flag} only applies to \`acorn backup policy update\`.`);
    const volume = stringOption(values, "volume");
    const database = stringOption(values, "database");
    if (volume !== undefined && (booleanOption(values, "postgres") || database !== undefined))
      throw usageError("Pass --volume or --postgres, not both.");
    const resource = await resolveResource(context, resourceRef);
    // A postgres database is dumped by default; any other resource names the volume to archive.
    let source: BackupTarget;
    if (volume !== undefined) source = { kind: "volume", volume };
    else if (booleanOption(values, "postgres") || database !== undefined || isExecutableDatabase(resource.spec))
      source = { kind: "postgres", ...(database === undefined ? {} : { database }) };
    else throw usageError(`${resource.slug} is not a database: pass --volume <key> to archive one of its volumes.`);
    const destination = await resolveDestination(context, destinationRef);
    const schedule = stringOption(values, "schedule");
    const body: CreateBackupPolicy = {
      source,
      destinationId: destination.id,
      schedule: schedule === undefined ? DEFAULT_BACKUP_SCHEDULE : parseSchedule(schedule),
      retention: retentionOf(values) ?? { count: DEFAULT_BACKUP_KEEP },
      ...(booleanOption(values, "encrypt") ? { encrypt: true } : {}),
      ...(booleanOption(values, "pre-deploy") ? { preDeploy: true } : {}),
      ...(booleanOption(values, "disabled") ? { enabled: false } : {}),
    };
    const client = await context.client();
    const policy = await unwrap(client.api.v1.resources({ resourceId: resource.id })["backup-policies"].post(body));
    emit(
      context,
      policy,
      () =>
        `Added a backup policy to ${resource.slug}:\n${describeBackupPolicy(policy, destination)}` +
        `Back up now with \`acorn backup run ${resource.slug} --policy ${policy.id}\`.\n`
    );
  },
};

function requirePolicyId(ref: string): string {
  if (!isUuid(ref))
    throw usageError(`"${ref}" is not a policy id: \`acorn backup policy list <resource>\` shows them.`);
  return ref;
}

export const backupPolicyUpdate: Command = {
  name: "backup policy update",
  usage:
    'acorn backup policy update <policy id> [--destination <destination>] [--schedule "<cron>"] [--keep <n>] ' +
    "[--max-age <duration>] [--encrypt|--no-encrypt] [--pre-deploy|--no-pre-deploy] [--enable|--disable]",
  summary: "Change the destination, schedule, retention, encryption or state of a backup policy; its source stays",
  options: { ...POLICY_OPTIONS, enable: { type: "boolean" }, disable: { type: "boolean" } },
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["policy id"]);
    const policyId = requirePolicyId(ref);
    const values = context.args.values;
    const client = await context.client();
    const current = await unwrap(client.api.v1["backup-policies"]({ policyId }).get());
    const destinationRef = stringOption(values, "destination");
    const destination = destinationRef ? await resolveDestination(context, destinationRef) : undefined;
    const schedule = stringOption(values, "schedule");
    const retention = retentionOf(values, current.retention);
    const encrypt = exclusive(values, "encrypt", "no-encrypt");
    const preDeploy = exclusive(values, "pre-deploy", "no-pre-deploy");
    const enabled = exclusive(values, "enable", "disable");
    const body: UpdateBackupPolicy = {
      ...(destination ? { destinationId: destination.id } : {}),
      ...(schedule === undefined ? {} : { schedule: parseSchedule(schedule) }),
      ...(retention === undefined ? {} : { retention }),
      ...(encrypt === undefined ? {} : { encrypt }),
      ...(preDeploy === undefined ? {} : { preDeploy }),
      ...(enabled === undefined ? {} : { enabled }),
    };
    if (Object.keys(body).length === 0) throw usageError("Pass at least one change.");
    const policy = await unwrap(client.api.v1["backup-policies"]({ policyId }).patch(body));
    emit(context, policy, () => `Updated backup policy ${policy.id}:\n${describeBackupPolicy(policy, destination)}`);
  },
};

export const backupPolicyRemove: Command = {
  name: "backup policy remove",
  usage: "acorn backup policy remove <policy id>",
  summary: "Remove a backup policy; the backups it made stay in their destination",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["policy id"]);
    const policyId = requirePolicyId(ref);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1["backup-policies"]({ policyId }).delete());
    emit(context, { policyId, accepted }, () => `Removed backup policy ${policyId}.\n`);
  },
};

// --- Preview seed (M5-K) --------------------------------------------------------------------------

/** The project's seed policy, or undefined when its preview policy has none (404). */
async function currentSeed(context: Context, projectId: string): Promise<SeedPolicy | undefined> {
  const client = await context.client();
  const { data, error } = await client.api.v1.projects({ projectId })["preview-policy"].seed.get();
  if (!error) return data;
  if (error.status === 404) return undefined;
  throw error;
}

function describeSeedSource(source: SeedSource): string {
  if (source.kind === "prod-snapshot")
    return source.resourceId
      ? `a dump of database ${source.resourceId} of the template environment, taken at each seed`
      : "a dump of the same database of the template environment, taken at each seed";
  if (source.runId) return `the backup run ${source.runId}`;
  return `the latest successful backup of policy ${source.policyId ?? "-"}`;
}

export function describeSeed(seed: SeedPolicy): string {
  return renderFields([
    ["Seed", seed.enabled ? "enabled" : "disabled"],
    ["Database", `${seed.resourceSlug}, in every preview`],
    ["From", describeSeedSource(seed.source)],
    ["Updated", formatDate(seed.updatedAt)],
  ]);
}

export const previewSeedShow: Command = {
  name: "preview seed show",
  usage: "acorn preview seed show [--project <project>]",
  summary: "Show how the database of each new preview is seeded",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const project = await resolveProject(context);
    const seed = await currentSeed(context, project.id);
    emit(context, seed ?? null, () =>
      seed
        ? `Preview seed of ${project.slug}:\n${describeSeed(seed)}`
        : `The previews of ${project.slug} start with an empty database. Seed them with \`acorn preview seed set\`.\n`
    );
  },
};

const SEED_SOURCES = ["snapshot", "backup"] as const;

export const previewSeedSet: Command = {
  name: "preview seed set",
  usage:
    "acorn preview seed set [--project <project>] --database <slug> " +
    "(--from snapshot [--source-resource <database>] | --from backup (--policy <id> | --run <id>)) [--enable|--disable]",
  summary:
    "Seed the database of each new preview from a dump of the template environment's database (snapshot) " +
    "or from a backup; a change keeps the fields not given",
  options: {
    database: { type: "string" },
    from: { type: "string" },
    "source-resource": { type: "string" },
    policy: { type: "string" },
    run: { type: "string" },
    enable: { type: "boolean" },
    disable: { type: "boolean" },
  },
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const values = context.args.values;
    const from = stringOption(values, "from");
    if (from !== undefined && !(SEED_SOURCES as readonly string[]).includes(from))
      throw usageError(`--from must be ${SEED_SOURCES.join(" or ")}.`);
    const policyId = stringOption(values, "policy");
    const runId = stringOption(values, "run");
    const sourceResource = stringOption(values, "source-resource");
    for (const [flag, id] of [
      ["policy", policyId],
      ["run", runId],
    ] as const)
      if (id !== undefined && !isUuid(id)) throw usageError(`--${flag} takes an id, got "${id}".`);
    const kind = from ?? (policyId || runId ? "backup" : sourceResource ? "snapshot" : undefined);
    if (kind === "snapshot" && (policyId || runId)) throw usageError("--policy and --run only apply to --from backup.");
    if (kind === "backup" && sourceResource) throw usageError("--source-resource only applies to --from snapshot.");

    const project = await resolveProject(context);
    const current = await currentSeed(context, project.id);
    const resourceSlug = stringOption(values, "database") ?? current?.resourceSlug;
    if (!resourceSlug)
      throw usageError("Pass --database <slug>: the database resource of the template and its previews.");
    let source: SeedSource | undefined = current?.source;
    if (kind === "snapshot") {
      const resource = sourceResource ? await resolveResource(context, sourceResource) : undefined;
      source = { kind: "prod-snapshot", ...(resource ? { resourceId: resource.id } : {}) };
    } else if (kind === "backup") {
      if (!policyId && !runId) throw usageError("--from backup needs --policy <id> or --run <id>.");
      source = { kind: "s3", ...(runId ? { runId } : {}), ...(policyId ? { policyId } : {}) };
    }
    if (!source) throw usageError("Pass --from snapshot or --from backup.");
    const enabled = exclusive(values, "enable", "disable") ?? current?.enabled ?? true;
    const body: PutSeedPolicy = { resourceSlug, source, enabled };
    const client = await context.client();
    const seed = await unwrap(client.api.v1.projects({ projectId: project.id })["preview-policy"].seed.put(body));
    emit(
      context,
      seed,
      () => `${current ? "Updated" : "Set"} the preview seed of ${project.slug}:\n${describeSeed(seed)}`
    );
  },
};

export const previewSeedRemove: Command = {
  name: "preview seed remove",
  usage: "acorn preview seed remove [--project <project>]",
  summary: "Stop seeding preview databases; the previews already seeded keep their data",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const project = await resolveProject(context);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1.projects({ projectId: project.id })["preview-policy"].seed.delete());
    emit(context, { projectId: project.id, accepted }, () => `The previews of ${project.slug} are no longer seeded.\n`);
  },
};

export const BACKUP_SETTINGS_COMMANDS: readonly Command[] = [
  backupDestinationList,
  backupDestinationAdd,
  backupDestinationShow,
  backupDestinationUpdate,
  backupDestinationRemove,
  backupPolicyList,
  backupPolicyAdd,
  backupPolicyUpdate,
  backupPolicyRemove,
  previewSeedShow,
  previewSeedSet,
  previewSeedRemove,
];
