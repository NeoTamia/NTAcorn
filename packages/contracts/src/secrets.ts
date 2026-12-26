import { Type, type Static, type StaticDecode } from "typebox";
import {
  DateTimeSchema,
  IdSchema,
  IssueSchema,
  SecretRefSchema,
  issue,
  type Issue,
  type Result,
  type SecretRef,
} from "./common";

// Secret providers of M5 (spec M5 2, M5-A to M5-D, NTA-69). A deployment spec carries SecretRef
// only (Q8); the control plane resolves them at apply time, freezes the values of the revision
// (encrypted, M5-B) and hands them to the agent in memory over mTLS. Provider credentials are
// encrypted at rest with the instance key and never returned by the API.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
const Url = Type.String({ pattern: "^https?://", maxLength: 2048 });
const Credential = Type.String({ minLength: 1, maxLength: 8192 });
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

/** Order of M5-C: the instance's own encrypted variables, then Infisical, Doppler and Vault. */
export const SECRET_PROVIDER_KINDS = ["builtin", "infisical", "doppler", "vault"] as const;
export const SecretProviderKindSchema = Type.Enum(SECRET_PROVIDER_KINDS);
export type SecretProviderKind = Static<typeof SecretProviderKindSchema>;

/**
 * `SecretRef.provider` of the builtin provider: the secret variables NTAcorn stores encrypted (Q8).
 * Its `key` is `<environment|resource>/<owner id>/<variable key>` (project-config). Any other
 * provider of a SecretRef is the id of a SecretProviderConfig.
 */
export const BUILTIN_SECRET_PROVIDER = "acorn";

/** Values shorter than this are not redacted from logs (M5-D): too many false positives. */
export const SECRET_REDACTION_MIN_LENGTH = 6;
/** What a redacted value becomes in a log line (M5-D). */
export const SECRET_REDACTION_MASK = "[redacted]";
/** Root of the per-deployment tmpfs of secret files on a node (M5-A). */
export const SECRETS_TMPFS_ROOT = "/run/acorn/secrets";
/** The tmpfs directory of a deployment's secret files (M5-A), removed with the deployment. */
export const secretsDirectory = (deploymentId: string): string => `${SECRETS_TMPFS_ROOT}/${deploymentId}`;

// Settings of each kind, as the API receives them. They hold credentials: the database stores them
// encrypted (SecretCipher) and the API returns only `SecretProviderConfig.endpoint`.

/** Infisical (NTA-33): Universal Auth of a machine identity, REST `v3/secrets/raw`. */
export const InfisicalSettingsSchema = Type.Object(
  {
    kind: Type.Literal("infisical"),
    /** Default https://app.infisical.com. */
    siteUrl: Type.Optional(Url),
    clientId: Credential,
    clientSecret: Credential,
  },
  strict
);
/** Doppler: a service token, scoped to one project and config by Doppler itself. */
export const DopplerSettingsSchema = Type.Object(
  {
    kind: Type.Literal("doppler"),
    /** Default https://api.doppler.com. */
    apiUrl: Type.Optional(Url),
    token: Credential,
  },
  strict
);
/** Vault KV v2, with a token or AppRole. */
export const VaultSettingsSchema = Type.Object(
  {
    kind: Type.Literal("vault"),
    address: Url,
    namespace: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    auth: Type.Union([
      Type.Object({ method: Type.Literal("token"), token: Credential }, strict),
      Type.Object(
        {
          method: Type.Literal("approle"),
          roleId: Credential,
          secretId: Credential,
          /** Mount of the AppRole auth method. Default `approle`. */
          mount: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        },
        strict
      ),
    ]),
  },
  strict
);
/** The builtin provider needs no setting: it reads the variables table. */
export const BuiltinSettingsSchema = Type.Object({ kind: Type.Literal("builtin") }, strict);

export const SecretProviderSettingsSchema = Type.Union([
  BuiltinSettingsSchema,
  InfisicalSettingsSchema,
  DopplerSettingsSchema,
  VaultSettingsSchema,
]);
export type SecretProviderSettings = Static<typeof SecretProviderSettingsSchema>;
export type InfisicalSettings = Static<typeof InfisicalSettingsSchema>;
export type DopplerSettings = Static<typeof DopplerSettingsSchema>;
export type VaultSettings = Static<typeof VaultSettingsSchema>;

/** A configured provider of an organization (spec M5 2). Its settings are never returned. */
export const SecretProviderConfigSchema = Type.Object(
  {
    id: IdSchema,
    orgId: IdSchema,
    kind: SecretProviderKindSchema,
    /** Unique in the organization; what the CLI and the UI show. */
    name: Name,
    /** Non-secret address of the provider (Infisical site, Doppler API, Vault address). */
    endpoint: Type.Optional(Type.String({ maxLength: 2048 })),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type SecretProviderConfig = StaticDecode<typeof SecretProviderConfigSchema>;

/**
 * Where a provider reads the secrets of a project, or of one environment of it (spec M5 2): the
 * Infisical project, environment and path, the Doppler project and config, the Vault mount and path.
 * A SecretRef key is relative to it. The environment binding wins over the project one.
 */
export const SecretProviderScopeSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("infisical"),
      /** Infisical project (workspace) id. */
      projectId: Type.String({ minLength: 1, maxLength: 256 }),
      /** Infisical environment slug (`dev`, `prod`). */
      environment: Type.String({ minLength: 1, maxLength: 64 }),
      /** Folder path. Default `/`. */
      path: Type.Optional(Type.String({ pattern: "^/", maxLength: 1024 })),
    },
    strict
  ),
  Type.Object(
    {
      kind: Type.Literal("doppler"),
      project: Type.String({ minLength: 1, maxLength: 256 }),
      config: Type.String({ minLength: 1, maxLength: 256 }),
    },
    strict
  ),
  Type.Object(
    {
      kind: Type.Literal("vault"),
      /** KV v2 mount. Default `secret`. */
      mount: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      /** Path below the mount, without a leading slash. */
      path: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    strict
  ),
  Type.Object({ kind: Type.Literal("builtin") }, strict),
]);
export type SecretProviderScope = Static<typeof SecretProviderScopeSchema>;

export const SecretProviderBindingSchema = Type.Object(
  {
    id: IdSchema,
    providerId: IdSchema,
    projectId: IdSchema,
    /** Absent: every environment of the project. */
    environmentId: Type.Optional(IdSchema),
    scope: SecretProviderScopeSchema,
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type SecretProviderBinding = StaticDecode<typeof SecretProviderBindingSchema>;

/** A resolved secret (spec M5 2). `value` lives in memory only; `version` when the provider gives one. */
export interface ResolvedSecret {
  ref: SecretRef;
  value: string;
  version?: string | undefined;
}

/** What a provider resolves for: the environment picks the binding, hence the path. */
export interface SecretResolveContext {
  environmentId: string;
  signal?: AbortSignal | undefined;
}

/**
 * A secret provider (spec M5 2), `fetch` only (M5-C). `resolve` returns one entry per ref, in the
 * order given; a missing secret throws SECRET_NOT_FOUND, an unreachable or refusing provider
 * SECRET_PROVIDER_UNAVAILABLE. Errors never carry a value or a credential.
 */
export interface SecretProvider {
  readonly kind: SecretProviderKind;
  resolve(refs: SecretRef[], ctx: SecretResolveContext): Promise<ResolvedSecret[]>;
  /** Checks the credentials and the bindings it can reach, without reading a value. */
  test(): Promise<Result<void, Issue[]>>;
}

/** The provider of each SecretRef (implemented by the API on secret_providers). */
export interface SecretProviderRegistry {
  /** Throws SECRET_PROVIDER_UNAVAILABLE for an unknown provider id. */
  forRef(ref: SecretRef, ctx: SecretResolveContext): Promise<SecretProvider>;
}

/**
 * One frozen secret of a deployment (M5-B), as `deployment_secret_snapshots` keeps it: the
 * provider version when there is one, else the HMAC fingerprint of the value; the value itself is
 * encrypted and only the store decrypts it.
 */
export interface FrozenSecret {
  /** `SecretMountSpec.key`. */
  key: string;
  ref: SecretRef;
  value: string;
  version?: string | undefined;
}

/**
 * Snapshots of the secrets of each deployment (M5-B, implemented by the database). Restart and
 * rollback reuse a snapshot; only a new deployment reads the providers again.
 */
export interface DeploymentSecretStore {
  /** Write-once, like the spec snapshot (I6): throws when the deployment already has one. */
  write(deploymentId: string, secrets: FrozenSecret[]): Promise<DeploymentSecretVersion[]>;
  /** Decrypted snapshot, or null when the deployment has none. */
  read(deploymentId: string): Promise<FrozenSecret[] | null>;
}

/** What the API shows of a frozen secret: never the value (GET /deployments/:deploymentId/secrets). */
export const DeploymentSecretVersionSchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    ref: SecretRefSchema,
    /** Provider version, else `hmac:<first 16 hex of the HMAC-SHA256>` of the value. */
    version: Type.String({ minLength: 1, maxLength: 128 }),
    createdAt: DateTimeSchema,
  },
  strict
);
export type DeploymentSecretVersion = StaticDecode<typeof DeploymentSecretVersionSchema>;
export const DeploymentSecretVersionListSchema = list(DeploymentSecretVersionSchema);
export type DeploymentSecretVersionList = StaticDecode<typeof DeploymentSecretVersionListSchema>;

/** A secret as the control plane hands it to an agent in a deploy operation (M5-A): in memory only. */
export const DeliveredSecretSchema = Type.Object(
  {
    /** `SecretMountSpec.key`. */
    key: Type.String({ minLength: 1, maxLength: 256 }),
    value: Type.String({ maxLength: 65_536 }),
  },
  strict
);
export type DeliveredSecret = Static<typeof DeliveredSecretSchema>;

/** Every SecretRef a spec needs, with the mount key it fills, deduplicated by key. */
export function secretRefsOf(spec: {
  secrets: { key: string; secretRef: SecretRef }[];
  services: { env: ({ name: string; secretRef: SecretRef } | { name: string; value: string })[] }[];
}): { key: string; ref: SecretRef }[] {
  const found = new Map<string, SecretRef>();
  for (const mount of spec.secrets) found.set(mount.key, mount.secretRef);
  // M1 specs carry env secrets in the service env; their key is the variable name.
  for (const service of spec.services)
    for (const entry of service.env)
      if ("secretRef" in entry && !found.has(entry.name)) found.set(entry.name, entry.secretRef);
  return [...found].map(([key, ref]) => ({ key, ref }));
}

// API v1 bodies (lot AA).

export const SecretProviderListSchema = list(SecretProviderConfigSchema);
export type SecretProviderList = StaticDecode<typeof SecretProviderListSchema>;
export const SecretProviderParamsSchema = Type.Object({ providerId: IdSchema }, strict);
export const SecretProviderBindingParamsSchema = Type.Object({ providerId: IdSchema, bindingId: IdSchema }, strict);

/** POST /secret-providers. `settings.kind` must be `kind`. */
export const CreateSecretProviderSchema = Type.Object(
  { name: Name, kind: SecretProviderKindSchema, settings: SecretProviderSettingsSchema },
  strict
);
export type CreateSecretProvider = Static<typeof CreateSecretProviderSchema>;

/** PATCH /secret-providers/:providerId: new settings replace the stored ones as a whole. */
export const UpdateSecretProviderSchema = Type.Object(
  { name: Type.Optional(Name), settings: Type.Optional(SecretProviderSettingsSchema) },
  { ...strict, minProperties: 1 }
);
export type UpdateSecretProvider = Static<typeof UpdateSecretProviderSchema>;

/** `settings.kind` must match the provider kind. */
export function validateSecretProviderSettings(kind: SecretProviderKind, settings: SecretProviderSettings): Issue[] {
  return settings.kind === kind ? [] : [issue("/settings/kind", "VALIDATION_ERROR", `Settings of a ${kind} provider`)];
}

/** POST /secret-providers/:providerId/bindings. `scope.kind` must be the provider kind. */
export const CreateSecretProviderBindingSchema = Type.Object(
  { projectId: IdSchema, environmentId: Type.Optional(IdSchema), scope: SecretProviderScopeSchema },
  strict
);
export type CreateSecretProviderBinding = Static<typeof CreateSecretProviderBindingSchema>;
export const SecretProviderBindingListSchema = list(SecretProviderBindingSchema);
export type SecretProviderBindingList = StaticDecode<typeof SecretProviderBindingListSchema>;

/** POST /secret-providers/:providerId/test. */
export const SecretProviderTestResultSchema = Type.Object(
  { ok: Type.Boolean(), issues: Type.Array(IssueSchema) },
  strict
);
export type SecretProviderTestResult = Static<typeof SecretProviderTestResultSchema>;
