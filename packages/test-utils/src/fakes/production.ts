import {
  AcornError,
  type BackupContext,
  type BackupDestination,
  type BackupDestinationKind,
  type BackupObject,
  type BackupSource,
  type BackupSourceKind,
  type BackupSubject,
  type DeploymentSecretStore,
  type DeploymentSecretVersion,
  type DeploymentSpec,
  type ForwardedLogLine,
  type FrozenSecret,
  type Issue,
  type LogForwarder,
  type LogForwarderKind,
  type LogLine,
  type LogRange,
  type LogStore,
  type LogStream,
  type LogTarget,
  type Notification,
  type NotificationChannelKind,
  type Notifier,
  type PreviewSeeder,
  type ResolvedSecret,
  type Result,
  type SecretProvider,
  type SecretProviderKind,
  type SecretProviderRegistry,
  type SecretRef,
  type SecretResolveContext,
} from "@neotamia/ntacorn-contracts";

// In-memory fakes of the M5 ports (spec M5 2): secret providers and snapshots, notifiers, log
// store and forwarders, backup sources and destinations, the preview seeder. The HTTP fakes of the
// external services (Apprise, Pushover, Loki, OTLP, Infisical, Doppler) are the `./services` entry.

/** A secret of a fake provider: its value and version, bumped by `rotate`. */
export interface FakeSecret {
  value: string;
  version: number;
}

export interface FakeSecretProvider extends SecretProvider {
  readonly secrets: Map<string, FakeSecret>;
  /** Every resolve call: the keys asked for, in order. */
  readonly calls: string[][];
  /** While true, every call fails with SECRET_PROVIDER_UNAVAILABLE. */
  unavailable: boolean;
  /** Without `versions`, resolve gives no version: the snapshot then keeps an HMAC fingerprint. */
  versions: boolean;
  /** A new value under the same key, with the next version (criterion 1 of spec M5 3.5). */
  rotate(key: string, value: string): void;
}

/** A provider holding `secrets` by key. A ref with a `version` gets that version only. */
export function createFakeSecretProvider(
  kind: SecretProviderKind = "vault",
  secrets: Record<string, string> = {}
): FakeSecretProvider {
  const store = new Map(Object.entries(secrets).map(([key, value]) => [key, { value, version: 1 }]));
  const history = new Map<string, Map<number, string>>(
    Object.entries(secrets).map(([key, value]) => [key, new Map([[1, value]])])
  );
  const provider: FakeSecretProvider = {
    kind,
    secrets: store,
    calls: [],
    unavailable: false,
    versions: true,
    rotate(key, value) {
      const next = (store.get(key)?.version ?? 0) + 1;
      store.set(key, { value, version: next });
      history.set(key, (history.get(key) ?? new Map()).set(next, value));
    },
    async resolve(refs: SecretRef[], ctx: SecretResolveContext): Promise<ResolvedSecret[]> {
      provider.calls.push(refs.map(ref => ref.key));
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      if (provider.unavailable) throw new AcornError("SECRET_PROVIDER_UNAVAILABLE", `The ${kind} provider is down`);
      return refs.map(ref => {
        const current = store.get(ref.key);
        const version = ref.version === undefined ? current?.version : Number(ref.version);
        const value = version === undefined ? undefined : history.get(ref.key)?.get(version);
        if (value === undefined || version === undefined)
          throw new AcornError("SECRET_NOT_FOUND", `No secret ${ref.key}`, { key: ref.key });
        return { ref, value, ...(provider.versions ? { version: String(version) } : {}) };
      });
    },
    async test(): Promise<Result<void, Issue[]>> {
      return provider.unavailable
        ? {
            ok: false,
            error: [{ path: "", code: "SECRET_PROVIDER_UNAVAILABLE", message: `The ${kind} provider is down` }],
          }
        : { ok: true, value: undefined };
    },
  };
  return provider;
}

/** Providers by `SecretRef.provider`. An unknown one fails with SECRET_PROVIDER_UNAVAILABLE. */
export function createFakeSecretProviderRegistry(
  providers: Record<string, SecretProvider>
): SecretProviderRegistry & { readonly asked: SecretResolveContext[] } {
  const asked: SecretResolveContext[] = [];
  return {
    asked,
    async forRef(ref, ctx) {
      asked.push(ctx);
      const provider = providers[ref.provider];
      if (!provider) throw new AcornError("SECRET_PROVIDER_UNAVAILABLE", `Unknown secret provider ${ref.provider}`);
      return provider;
    },
  };
}

/** `hmac:` and 16 hex characters of an HMAC-SHA256 of the value, as the database fingerprints it. */
export function fakeSecretFingerprint(value: string, key = "test-fingerprint-key"): string {
  return `hmac:${new Bun.CryptoHasher("sha256", key).update(value).digest("hex").slice(0, 16)}`;
}

export interface MemorySecretStore extends DeploymentSecretStore {
  /** Snapshots by deployment id, values in clear (tests only). */
  readonly snapshots: Map<string, FrozenSecret[]>;
}

/** Write-once snapshots (M5-B); versions fall back to fakeSecretFingerprint. */
export function createMemorySecretStore(): MemorySecretStore {
  const snapshots = new Map<string, FrozenSecret[]>();
  return {
    snapshots,
    async write(deploymentId, secrets): Promise<DeploymentSecretVersion[]> {
      if (snapshots.has(deploymentId))
        throw new AcornError("DEPLOYMENT_STATE_CONFLICT", `Deployment ${deploymentId} already has a secret snapshot`);
      snapshots.set(deploymentId, structuredClone(secrets));
      const createdAt = new Date();
      return secrets.map(secret => ({
        key: secret.key,
        ref: secret.ref,
        version: secret.version ?? fakeSecretFingerprint(secret.value),
        createdAt,
      }));
    },
    async read(deploymentId) {
      const found = snapshots.get(deploymentId);
      return found ? structuredClone(found) : null;
    },
  };
}

export interface FakeNotifier extends Notifier {
  readonly sent: Notification[];
  /** Fails the next sends with NOTIFICATION_FAILED. */
  failNext(count?: number): void;
}

export function createFakeNotifier(kind: NotificationChannelKind = "apprise"): FakeNotifier {
  let failures = 0;
  const sent: Notification[] = [];
  return {
    kind,
    sent,
    failNext(count = 1) {
      failures += count;
    },
    async send(message) {
      if (failures > 0) {
        failures -= 1;
        throw new AcornError("NOTIFICATION_FAILED", `The ${kind} channel refused the notification`);
      }
      sent.push(structuredClone(message));
    },
  };
}

export interface MemoryLogStore extends LogStore {
  /** Lines by deployment id and stream. */
  readonly files: Map<string, { target: LogTarget; streams: Map<LogStream, LogLine[]> }>;
}

/** File logs in memory: rotation is not modelled, retention (`prune`) is, by revision. */
export function createMemoryLogStore(): MemoryLogStore {
  const files: MemoryLogStore["files"] = new Map();
  return {
    files,
    async append(target, lines) {
      const file = files.get(target.deploymentId) ?? { target, streams: new Map<LogStream, LogLine[]>() };
      files.set(target.deploymentId, file);
      for (const line of lines) file.streams.set(line.stream, [...(file.streams.get(line.stream) ?? []), line]);
    },
    async *read(deploymentId: string, stream: LogStream, range: LogRange): AsyncIterable<LogLine> {
      const lines = files.get(deploymentId)?.streams.get(stream);
      if (!lines) throw new AcornError("DEPLOYMENT_NOT_FOUND", `No logs for deployment ${deploymentId}`);
      const start = range.tail === undefined ? (range.offset ?? 0) : Math.max(0, lines.length - range.tail);
      const end = range.limit === undefined ? lines.length : start + range.limit;
      yield* lines.slice(start, end);
    },
    async prune(resourceId, keep) {
      const ofResource = [...files.values()]
        .filter(file => file.target.resourceId === resourceId)
        .toSorted((a, b) => b.target.revision - a.target.revision);
      const removed = ofResource.slice(keep).map(file => file.target.deploymentId);
      for (const id of removed) files.delete(id);
      return removed;
    },
  };
}

export interface FakeLogForwarder extends LogForwarder {
  readonly batches: ForwardedLogLine[][];
  failNext(count?: number): void;
}

export function createFakeLogForwarder(kind: LogForwarderKind = "loki"): FakeLogForwarder {
  let failures = 0;
  const batches: ForwardedLogLine[][] = [];
  return {
    kind,
    batches,
    failNext(count = 1) {
      failures += count;
    },
    async push(batch) {
      if (failures > 0) {
        failures -= 1;
        throw new Error(`The ${kind} backend refused the batch`);
      }
      batches.push(structuredClone(batch));
    },
  };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export interface MemoryBackupDestination extends BackupDestination {
  readonly objects: Map<string, { bytes: Uint8Array; modifiedAt: Date }>;
}

export function createMemoryBackupDestination(kind: BackupDestinationKind = "s3"): MemoryBackupDestination {
  const objects: MemoryBackupDestination["objects"] = new Map();
  return {
    kind,
    objects,
    async put(key, stream) {
      const bytes = await collect(stream);
      objects.set(key, { bytes, modifiedAt: new Date() });
      return { sizeBytes: bytes.byteLength };
    },
    async *get(key: string): AsyncIterable<Uint8Array> {
      const found = objects.get(key);
      if (!found) throw new AcornError("NOT_FOUND", `No backup object ${key}`);
      yield found.bytes;
    },
    async list(prefix): Promise<BackupObject[]> {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, found]) => ({ key, sizeBytes: found.bytes.byteLength, modifiedAt: found.modifiedAt }))
        .toSorted((a, b) => a.modifiedAt.getTime() - b.modifiedAt.getTime() || a.key.localeCompare(b.key));
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

export interface FakeBackupSource extends BackupSource {
  /** What `backup` streams. */
  content: Uint8Array;
  /** Every restore: the subject and the bytes received. */
  readonly restored: { subject: BackupSubject; bytes: Uint8Array }[];
}

export function createFakeBackupSource(
  kind: BackupSourceKind = "volume",
  content: Uint8Array = new TextEncoder().encode("backup")
): FakeBackupSource {
  const source: FakeBackupSource = {
    kind,
    content,
    restored: [],
    async *backup(_subject: BackupSubject, ctx: BackupContext): AsyncIterable<Uint8Array> {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      yield source.content;
    },
    async restore(subject, stream, ctx) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      source.restored.push({ subject, bytes: await collect(stream) });
    },
  };
  return source;
}

export interface FakePreviewSeeder extends PreviewSeeder {
  /** Deployment specs it was called for. */
  readonly calls: DeploymentSpec[];
  /** Environments seeded so far: the next call for one of them is `skipped`. */
  readonly seeded: Set<string>;
  /** Fails the next call with RESTORE_FAILED. */
  failNext(): void;
}

/** Seeds each preview environment once, on the first call for it. */
export function createFakePreviewSeeder(): FakePreviewSeeder {
  let fail = false;
  const seeder: FakePreviewSeeder = {
    calls: [],
    seeded: new Set(),
    failNext() {
      fail = true;
    },
    async ensureSeeded({ spec }, ctx) {
      seeder.calls.push(spec);
      if (ctx.signal.aborted) throw ctx.signal.reason;
      if (fail) {
        fail = false;
        throw new AcornError("RESTORE_FAILED", "The preview database could not be seeded");
      }
      if (seeder.seeded.has(spec.environment.id)) return "skipped";
      seeder.seeded.add(spec.environment.id);
      return "seeded";
    },
  };
  return seeder;
}
