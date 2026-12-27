import { Type, type Static, type StaticDecode } from "typebox";
import { AcornError } from "./errors";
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
import type { ConfigVariable } from "./config";

// Secret providers of M5 (spec M5 2, M5-A to M5-D, NTA-69). A deployment spec carries SecretRef
// only (Q8); the control plane resolves them at apply time, freezes the values of the revision
// (encrypted, M5-B) and hands them to the agent in memory over mTLS. Provider credentials are
// encrypted at rest with the instance key and never returned by the API.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
/**
 * An http(s) URL without userinfo (security review L9): `https://user:pass@vault` would keep a
 * credential in the endpoint, which the API shows, outside the encrypted settings.
 */
const Url = Type.String({ pattern: "^https?://[^/?#@\\s]+([/?#]\\S*)?$", maxLength: 2048 });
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
  /** The resource deployed: the builtin provider refuses a reference to another resource's variable. */
  resourceId?: string | undefined;
  /**
   * The variables the deployment's context loaded when it started (decrypted). The builtin provider
   * reads them instead of the database, so a variable changed during a deployment waits for the
   * next one (NTA-44).
   */
  variables?: readonly ConfigVariable[] | undefined;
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

/** Mode of a secret file in a deployment's tmpfs directory (M5-A): read-only for its owner. */
export const SECRET_FILE_MODE = 0o400;

/**
 * The per-deployment tmpfs of secret files on a node (M5-A), implemented by `@neotamia/ntacorn-
 * secrets/tmpfs` and used by the Docker runtime: one directory per deployment
 * (`secretsDirectory`), one file per secret, removed once the deployment is replaced or removed.
 * A deployment with secrets gets every one written, the `env` ones included, so that the node can
 * redact its logs after a restart (NTA-113); only the `file` targets are mounted.
 */
export interface DeploymentSecretFiles {
  /** Replaces the directory of the deployment; returns the path of each key's file. */
  write(
    target: { deploymentId: string; resourceId: string },
    secrets: readonly DeliveredSecret[]
  ): Promise<Record<string, string>>;
  /** The secrets of a deployment, or null when its directory is gone (node restarted, removed). */
  read(deploymentId: string): Promise<DeliveredSecret[] | null>;
  /** Removes the directories of the resource's other deployments; returns their ids. */
  retain(resourceId: string, deploymentId: string): Promise<string[]>;
  /** Removes every directory of the resource; returns the deployment ids. */
  removeResource(resourceId: string): Promise<string[]>;
}

const refKeyOf = (ref: SecretRef): string => JSON.stringify([ref.provider, ref.key, ref.version ?? null]);

/** What a resolver gives for every secret of a spec, by key (M5-A): the payload of `deploy.secrets`. */
export async function deliveredSecrets(
  spec: Parameters<typeof secretRefsOf>[0],
  resolver: { resolve(ref: SecretRef): Promise<string> } | undefined
): Promise<DeliveredSecret[]> {
  const needed = secretRefsOf(spec);
  if (needed.length === 0) return [];
  if (!resolver) throw new AcornError("SECRET_NOT_FOUND", "The secrets of the deployment were not resolved");
  return Promise.all(needed.map(async ({ key, ref }) => ({ key, value: await resolver.resolve(ref) })));
}

/** The resolver of a spec over the secrets a deploy operation carried (agent side of M5-A). */
export function deliveredSecretResolver(
  spec: Parameters<typeof secretRefsOf>[0],
  delivered: readonly DeliveredSecret[]
): { resolve(ref: SecretRef): Promise<string> } {
  const values = new Map(delivered.map(secret => [secret.key, secret.value]));
  const byRef = new Map<string, string>();
  for (const { key, ref } of secretRefsOf(spec)) {
    const value = values.get(key);
    if (value !== undefined) byRef.set(refKeyOf(ref), value);
  }
  return {
    async resolve(ref) {
      const value = byRef.get(refKeyOf(ref));
      if (value === undefined)
        throw new AcornError("SECRET_NOT_FOUND", "The secret was not delivered with the deployment");
      return value;
    },
  };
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
  if (settings.kind !== kind) return [issue("/settings/kind", "VALIDATION_ERROR", `Settings of a ${kind} provider`)];
  const urls: [string, string | undefined][] =
    settings.kind === "infisical"
      ? [["siteUrl", settings.siteUrl]]
      : settings.kind === "doppler"
        ? [["apiUrl", settings.apiUrl]]
        : settings.kind === "vault"
          ? [["address", settings.address]]
          : [];
  return urls.flatMap(([field, value]) => {
    if (value === undefined) return [];
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      url = undefined;
    }
    if (url && url.username === "" && url.password === "") return [];
    return [issue(`/settings/${field}`, "VALIDATION_ERROR", "A URL without credentials (no user:password@)")];
  });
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
