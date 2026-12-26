import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, DurationSchema, IdSchema, SlugSchema, issue, type Issue } from "./common";
import { DeploymentSpecSchema, type DeploymentSpec } from "./deployment-spec";
import { DeploymentErrorSchema } from "./domain";
import type { LogSink, RuntimeEvent } from "./ports";

// Backups and preview seeds of M5 (spec M5 2, M5-I, M5-K, NTA-67). Sources: a volume (tar by a
// pinned busybox sidecar) and PostgreSQL (pg_dump, custom format, by a postgres sidecar of the same
// major). Destinations: a folder of the node and S3 (Bun.S3Client). The control plane schedules
// with cron, keeps a policy's retention, and may encrypt client side with a separate backup key.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

export const BackupSourceKindSchema = Type.Enum(["volume", "postgres"]);
export type BackupSourceKind = Static<typeof BackupSourceKindSchema>;
export const BackupDestinationKindSchema = Type.Enum(["local", "s3"]);
export type BackupDestinationKind = Static<typeof BackupDestinationKindSchema>;

/**
 * Sidecar images of the sources (M5-I), pinned by digest. A postgres dump uses the official image
 * of the database's own major (`postgres:<major>`), pinned by lot AD with the database image.
 */
export const BACKUP_SIDECAR_IMAGES = {
  busybox: "busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028",
} as const;

/** What a policy backs up: a volume of the resource (by its key), or its PostgreSQL database. */
export const BackupTargetSchema = Type.Union([
  Type.Object({ kind: Type.Literal("volume"), volume: SlugSchema }, strict),
  Type.Object(
    {
      kind: Type.Literal("postgres"),
      /** Database name. Default: the database of the resource (`postgres`). */
      database: Type.Optional(Type.String({ minLength: 1, maxLength: 63, pattern: "^[A-Za-z_][A-Za-z0-9_$]*$" })),
    },
    strict
  ),
]);
export type BackupTarget = Static<typeof BackupTargetSchema>;

/** Kept per policy: the `count` most recent runs and those younger than `maxAge`; at least one bound. */
export const BackupRetentionSchema = Type.Object(
  {
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    maxAge: Type.Optional(DurationSchema),
  },
  { ...strict, minProperties: 1 }
);
export type BackupRetention = Static<typeof BackupRetentionSchema>;

/** Settings of a destination. S3 keys are credentials: stored encrypted, never returned. */
export const BackupDestinationSettingsSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("local"),
      /** Absolute folder on the node that runs the backup. */
      path: Type.String({ pattern: "^/", maxLength: 1024 }),
    },
    strict
  ),
  Type.Object(
    {
      kind: Type.Literal("s3"),
      /** S3-compatible endpoint (MinIO, Scaleway...). Default AWS for the region. */
      endpoint: Type.Optional(Type.String({ pattern: "^https?://", maxLength: 2048 })),
      region: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      bucket: Type.String({ minLength: 3, maxLength: 63 }),
      /** Key prefix of every object, without a leading slash. */
      prefix: Type.Optional(Type.String({ maxLength: 512 })),
      accessKeyId: Type.String({ minLength: 1, maxLength: 256 }),
      secretAccessKey: Type.String({ minLength: 1, maxLength: 1024 }),
      /** Virtual-hosted style requests; MinIO and most self-hosted servers use the path style. */
      virtualHostedStyle: Type.Optional(Type.Boolean()),
    },
    strict
  ),
]);
export type BackupDestinationSettings = Static<typeof BackupDestinationSettingsSchema>;

/** A destination of an organization (spec M5 2), without its credentials. */
export const BackupDestinationConfigSchema = Type.Object(
  {
    id: IdSchema,
    orgId: IdSchema,
    kind: BackupDestinationKindSchema,
    name: Name,
    /** `s3://<bucket>/<prefix>` or the local path: where the objects go, no credential. */
    location: Type.String({ minLength: 1, maxLength: 2048 }),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type BackupDestinationConfig = StaticDecode<typeof BackupDestinationConfigSchema>;

export const BackupPolicySchema = Type.Object(
  {
    id: IdSchema,
    resourceId: IdSchema,
    source: BackupTargetSchema,
    destinationId: IdSchema,
    /** Five-field cron expression, UTC (validateCronExpression). */
    schedule: Type.String({ minLength: 1, maxLength: 128 }),
    retention: BackupRetentionSchema,
    /** Client-side AES-256-GCM with the backup key (ACORN_BACKUP_KEY_FILE), distinct from the instance key. */
    encrypt: Type.Boolean(),
    /** Backs up before each production deployment of the resource (M5-I). */
    preDeploy: Type.Boolean(),
    enabled: Type.Boolean(),
    lastRunAt: Type.Optional(DateTimeSchema),
    nextRunAt: Type.Optional(DateTimeSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type BackupPolicy = StaticDecode<typeof BackupPolicySchema>;

export const BACKUP_RUN_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export const BackupRunStatusSchema = Type.Enum(BACKUP_RUN_STATUSES);
export type BackupRunStatus = Static<typeof BackupRunStatusSchema>;
export const BackupRunTriggerSchema = Type.Enum(["schedule", "manual", "pre_deploy"]);
export type BackupRunTrigger = Static<typeof BackupRunTriggerSchema>;

/** One backup (spec M5 2): status, size, object key, duration and error. */
export const BackupRunSchema = Type.Object(
  {
    id: IdSchema,
    policyId: IdSchema,
    resourceId: IdSchema,
    status: BackupRunStatusSchema,
    trigger: BackupRunTriggerSchema,
    /** Object key in the destination, set once the upload started. */
    key: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    encrypted: Type.Boolean(),
    error: Type.Optional(DeploymentErrorSchema),
    createdAt: DateTimeSchema,
    startedAt: Type.Optional(DateTimeSchema),
    finishedAt: Type.Optional(DateTimeSchema),
  },
  strict
);
export type BackupRun = StaticDecode<typeof BackupRunSchema>;

/**
 * Seed of a preview database (M5-K, NTA-32), one per preview policy: restored into the preview's
 * database resource `resourceSlug` before its applications are first applied. `s3` restores an
 * existing backup (a run, else the latest of a policy); `prod-snapshot` dumps the database of the
 * template environment on the fly.
 */
export const SeedSourceSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("s3"),
      /** A given run, else the latest succeeded run of `policyId`. */
      runId: Type.Optional(IdSchema),
      policyId: Type.Optional(IdSchema),
    },
    { ...strict, minProperties: 2 }
  ),
  Type.Object(
    {
      kind: Type.Literal("prod-snapshot"),
      /** Database resource of the template environment to dump. Default: the one of `resourceSlug`. */
      resourceId: Type.Optional(IdSchema),
    },
    strict
  ),
]);
export type SeedSource = Static<typeof SeedSourceSchema>;

export const SeedPolicySchema = Type.Object(
  {
    projectId: IdSchema,
    /** Slug of the database resource, the same in the template and in every preview. */
    resourceSlug: SlugSchema,
    source: SeedSourceSchema,
    enabled: Type.Boolean(),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type SeedPolicy = StaticDecode<typeof SeedPolicySchema>;

// Ports (spec M5 2). Streams are chunks of bytes; a destination never buffers a whole backup.

export interface BackupContext {
  signal: AbortSignal;
  log: LogSink;
}

/** The resource a source reads or restores, on the node of its environment. */
export interface BackupSubject {
  spec: DeploymentSpec;
  target: BackupTarget;
  /**
   * The database password of a postgres subject (its DATABASE_PASSWORD_VARIABLE), kept in memory
   * and given to the sidecar through its environment, never as an argument.
   */
  password?: string | undefined;
}

export interface BackupSource {
  readonly kind: BackupSourceKind;
  backup(subject: BackupSubject, ctx: BackupContext): AsyncIterable<Uint8Array>;
  /** Restores into the subject (a new volume, the preview database). Throws RESTORE_FAILED. */
  restore(subject: BackupSubject, stream: AsyncIterable<Uint8Array>, ctx: BackupContext): Promise<void>;
}

export interface BackupObject {
  key: string;
  sizeBytes: number;
  modifiedAt: Date;
}

export interface BackupDestination {
  readonly kind: BackupDestinationKind;
  /** Writes the object, replacing any object of the same key. Returns its size. */
  put(key: string, stream: AsyncIterable<Uint8Array>): Promise<{ sizeBytes: number }>;
  /** Throws NOT_FOUND for an unknown key. */
  get(key: string): AsyncIterable<Uint8Array>;
  /** Objects under the prefix, oldest first. */
  list(prefix: string): Promise<BackupObject[]>;
  /** Removing an absent key is not an error. */
  delete(key: string): Promise<void>;
}

/**
 * The `seed` step of the pipeline (M5-K), for preview environments: seeds the preview's database
 * from the seed policy before its applications are first applied. A no-op (`skipped`) without a
 * policy, for the database resource itself, or once seeded. Throws RESTORE_FAILED.
 */
export interface PreviewSeeder {
  ensureSeeded(
    input: { deploymentId: string; spec: DeploymentSpec },
    ctx: BackupContext
  ): Promise<"seeded" | "skipped">;
}

/** Object key of a run: `<prefix><resourceId>/<policyId>/<runId>.<tar|dump>[.enc]`. */
export function backupObjectKey(input: {
  prefix?: string | undefined;
  resourceId: string;
  policyId: string;
  runId: string;
  source: BackupSourceKind;
  encrypted: boolean;
}): string {
  const extension = input.source === "volume" ? "tar" : "dump";
  const prefix = input.prefix ? (input.prefix.endsWith("/") ? input.prefix : `${input.prefix}/`) : "";
  return `${prefix}${input.resourceId}/${input.policyId}/${input.runId}.${extension}${input.encrypted ? ".enc" : ""}`;
}

// Cron expressions (M5-I): minute, hour, day of month, month, day of week; `*`, numbers, ranges,
// steps and lists, or one of the @ macros. Names of months and days are refused (one spelling).

const CRON_MACROS = new Set(["@hourly", "@daily", "@weekly", "@monthly", "@yearly"]);
const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

function cronPartValid(part: string, min: number, max: number): boolean {
  const [range, step, extra] = part.split("/");
  if (extra !== undefined || range === undefined || range === "") return false;
  if (step !== undefined && !/^[1-9][0-9]*$/.test(step)) return false;
  if (range === "*") return true;
  const match = /^([0-9]+)(?:-([0-9]+))?$/.exec(range);
  if (!match) return false;
  const from = Number(match[1]);
  const to = match[2] === undefined ? from : Number(match[2]);
  return from >= min && to <= max && from <= to;
}

/** Issues of a cron expression (code VALIDATION_ERROR), empty when valid. */
export function validateCronExpression(expression: string, path = "/schedule"): Issue[] {
  const value = expression.trim();
  if (CRON_MACROS.has(value)) return [];
  const fields = value.split(/\s+/);
  if (fields.length !== CRON_FIELDS.length)
    return [issue(path, "VALIDATION_ERROR", "A schedule has five fields: minute hour day month weekday")];
  for (const [index, field] of fields.entries()) {
    const { name, min, max } = CRON_FIELDS[index] as (typeof CRON_FIELDS)[number];
    if (!field.split(",").every(part => cronPartValid(part, min, max)))
      return [issue(path, "VALIDATION_ERROR", `Invalid ${name} field "${field}" (${min} to ${max})`)];
  }
  return [];
}

// API v1 bodies (lot AD).

export const BackupDestinationListSchema = list(BackupDestinationConfigSchema);
export type BackupDestinationList = StaticDecode<typeof BackupDestinationListSchema>;
export const BackupDestinationParamsSchema = Type.Object({ destinationId: IdSchema }, strict);
export const BackupPolicyListSchema = list(BackupPolicySchema);
export type BackupPolicyList = StaticDecode<typeof BackupPolicyListSchema>;
export const BackupPolicyParamsSchema = Type.Object({ policyId: IdSchema }, strict);
export const BackupRunListSchema = list(BackupRunSchema);
export type BackupRunList = StaticDecode<typeof BackupRunListSchema>;
export const BackupRunParamsSchema = Type.Object({ runId: IdSchema }, strict);

/** POST /backup-destinations. */
export const CreateBackupDestinationSchema = Type.Object(
  { name: Name, settings: BackupDestinationSettingsSchema },
  strict
);
export type CreateBackupDestination = Static<typeof CreateBackupDestinationSchema>;
/** PATCH /backup-destinations/:destinationId: new settings replace the stored ones (same kind). */
export const UpdateBackupDestinationSchema = Type.Object(
  { name: Type.Optional(Name), settings: Type.Optional(BackupDestinationSettingsSchema) },
  { ...strict, minProperties: 1 }
);
export type UpdateBackupDestination = Static<typeof UpdateBackupDestinationSchema>;

/** POST /resources/:resourceId/backup-policies. */
export const CreateBackupPolicySchema = Type.Object(
  {
    source: BackupTargetSchema,
    destinationId: IdSchema,
    schedule: Type.String({ minLength: 1, maxLength: 128 }),
    retention: BackupRetentionSchema,
    encrypt: Type.Optional(Type.Boolean({ default: false })),
    preDeploy: Type.Optional(Type.Boolean({ default: false })),
    enabled: Type.Optional(Type.Boolean({ default: true })),
  },
  strict
);
export type CreateBackupPolicy = Static<typeof CreateBackupPolicySchema>;

export const UpdateBackupPolicySchema = Type.Object(
  {
    destinationId: Type.Optional(IdSchema),
    schedule: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    retention: Type.Optional(BackupRetentionSchema),
    encrypt: Type.Optional(Type.Boolean()),
    preDeploy: Type.Optional(Type.Boolean()),
    enabled: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateBackupPolicy = Static<typeof UpdateBackupPolicySchema>;

/**
 * POST /backup-runs/:runId/restore (202). Default target: the run's own resource and volume. A
 * `volume` restores into another (new) volume of the resource, as criterion 5 of spec M5 3.5 does.
 */
export const RestoreBackupSchema = Type.Object(
  { resourceId: Type.Optional(IdSchema), volume: Type.Optional(SlugSchema) },
  strict
);
export type RestoreBackup = Static<typeof RestoreBackupSchema>;

/** PUT /projects/:projectId/preview-policy/seed. */
export const PutSeedPolicySchema = Type.Object(
  { resourceSlug: SlugSchema, source: SeedSourceSchema, enabled: Type.Optional(Type.Boolean({ default: true })) },
  strict
);
export type PutSeedPolicy = Static<typeof PutSeedPolicySchema>;

// Transfers on the node (lot AD): every backup, restore and preview seed runs on the node of the
// resource, through the agent (`backup` operation of the M2 protocol; the LocalAgent in process),
// so the data never crosses the control plane. A transfer reads from a source or a destination
// and writes to the other kind, or from a source straight into another (`prod-snapshot` seeds).

const Password = Type.String({ minLength: 1, maxLength: 1024 });

/** A resource of the node, as a source reads or restores it (BackupSubject). */
export const AgentBackupSubjectSchema = Type.Object(
  {
    spec: DeploymentSpecSchema,
    target: BackupTargetSchema,
    /** Kept in memory by the agent, given to the sidecar through its environment. Never journaled. */
    password: Type.Optional(Password),
  },
  strict
);
export type AgentBackupSubject = Static<typeof AgentBackupSubjectSchema>;

/** An object of a destination, with the destination's settings (credentials kept in memory). */
export const AgentBackupObjectSchema = Type.Object(
  { destination: BackupDestinationSettingsSchema, key: Type.String({ minLength: 1, maxLength: 1024 }) },
  strict
);
export type AgentBackupObject = Static<typeof AgentBackupObjectSchema>;

export const BackupEndpointSchema = Type.Union([
  Type.Object({ kind: Type.Literal("source"), subject: AgentBackupSubjectSchema }, strict),
  Type.Object({ kind: Type.Literal("object"), object: AgentBackupObjectSchema }, strict),
]);
export type BackupEndpoint = Static<typeof BackupEndpointSchema>;

/**
 * The `backup` operation of the agent: `from` a source to an object (a backup), from an object to a
 * source (a restore, an `s3` seed), or from a source to a source (a `prod-snapshot` seed). With
 * `encryptionKey` (base64 of the 32-byte backup key, kept in memory) the object side is encrypted
 * on write and decrypted on read (M5-I).
 */
export const BackupTransferSchema = Type.Object(
  {
    from: BackupEndpointSchema,
    to: BackupEndpointSchema,
    encryptionKey: Type.Optional(Type.String({ minLength: 44, maxLength: 44 })),
  },
  strict
);
export type BackupTransfer = Static<typeof BackupTransferSchema>;

/** Bytes written to `to` (the object size, encryption included). */
export const BackupTransferResultSchema = Type.Object({ sizeBytes: Type.Integer({ minimum: 0 }) }, strict);
export type BackupTransferResult = Static<typeof BackupTransferResultSchema>;

/** Issues of a transfer: an object on at least one side, the encryption only with one. */
export function validateBackupTransfer(transfer: BackupTransfer): Issue[] {
  if (transfer.from.kind === "object" && transfer.to.kind === "object")
    return [issue("/to", "VALIDATION_ERROR", "A transfer copies between a source and a destination object")];
  if (transfer.encryptionKey !== undefined && transfer.from.kind === "source" && transfer.to.kind === "source")
    return [issue("/encryptionKey", "VALIDATION_ERROR", "A source to source transfer stores nothing to encrypt")];
  return [];
}

/** What a transfer receives beside its payload: cancellation and progress. */
export interface BackupTransferContext {
  signal: AbortSignal;
  emit(event: RuntimeEvent): void;
}
