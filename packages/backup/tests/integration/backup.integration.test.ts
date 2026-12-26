import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LABELS,
  volumeName,
  type BackupDestinationSettings,
  type BackupTransfer,
  type RuntimeEvent,
  type SeedPolicy,
} from "@neotamia/ntacorn-contracts";
import { dockerAvailable, startMinio, type MinioServer } from "@neotamia/ntacorn-test-utils/minio";
import { createS3Destination } from "@/destination/s3";
import { encodeBackupKey } from "@/encryption";
import { createPreviewSeeder } from "@/seed";
import { createBackupTransferRunner } from "@/transfer";
import {
  INSTANCE_ID,
  RUN_ID,
  cleanup,
  createNetwork,
  createVolume,
  docker,
  psql,
  specOf,
  startPostgres,
  volumeDigest,
} from "./docker";

// Lot AD on the real Docker engine and an S3 server (S3Mock through `startMinio`): criterion 5 of
// spec M5 3.5 (a volume to S3 and back into a new volume, same checksum), a PostgreSQL dump and
// restore, the encryption on the way, and the `prod-snapshot` seed of a preview database before
// its application first starts (criterion 6).

const available = await dockerAvailable();
const NETWORK = `acorn-test-${RUN_ID}`;
const PASSWORD = `test-${crypto.randomUUID()}`;
const events: RuntimeEvent[] = [];
const ctx = () => ({ signal: AbortSignal.timeout(120_000), emit: (event: RuntimeEvent) => events.push(event) });
const runner = createBackupTransferRunner();
let s3: MinioServer;
let settings: BackupDestinationSettings & { kind: "s3" };
const localRoot = mkdtempSync(join(tmpdir(), "acorn-backup-it-"));

beforeAll(async () => {
  if (!available) return;
  s3 = await startMinio({
    port: Number(process.env.TEST_MINIO_PORT ?? 18740),
    buckets: ["acorn-backups"],
    name: "acorn-test-lotad-s3",
  });
  settings = {
    kind: "s3",
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: "acorn-backups",
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
  };
  await createNetwork(NETWORK);
}, 120_000);

afterAll(async () => {
  if (!available) return;
  await s3?.stop();
  await cleanup();
  rmSync(localRoot, { recursive: true, force: true });
}, 60_000);

describe.skipIf(!available)("volume backups (NTA-34, criterion 5)", () => {
  test("a volume goes to S3 as a tar and comes back identical in a new volume", async () => {
    const spec = specOf({ slug: "files", volumes: ["data"] });
    const source = volumeName(spec.resource.id, "data");
    await createVolume(
      source,
      "mkdir -p sub/deep && echo hello > a.txt && head -c 300000 /dev/urandom > sub/deep/b.bin && chmod 600 a.txt"
    );
    const key = `acorn/${spec.resource.id}/policy/run.tar`;
    const backup: BackupTransfer = {
      from: { kind: "source", subject: { spec, target: { kind: "volume", volume: "data" } } },
      to: { kind: "object", object: { destination: settings, key } },
    };
    const { sizeBytes } = await runner(backup, ctx());
    expect(sizeBytes).toBeGreaterThan(300_000);
    const listed = await createS3Destination(settings).list(`acorn/${spec.resource.id}/`);
    expect(listed.map(entry => [entry.key, entry.sizeBytes])).toEqual([[key, sizeBytes]]);

    // Restore into another (new) volume of the resource.
    await runner(
      {
        from: { kind: "object", object: { destination: settings, key } },
        to: { kind: "source", subject: { spec, target: { kind: "volume", volume: "restored" } } },
      },
      ctx()
    );
    const restored = volumeName(spec.resource.id, "restored");
    expect(await volumeDigest(restored)).toBe(await volumeDigest(source));
    const labels = JSON.parse(await docker(["volume", "inspect", "--format", "{{json .Labels}}", restored])) as Record<
      string,
      string
    >;
    expect(labels[LABELS.resource]).toBe(spec.resource.id);
    expect(labels[LABELS.instance]).toBe(INSTANCE_ID);
    expect(labels[LABELS.volumeRetention]).toBe("retain");
  }, 120_000);

  test("an encrypted backup is unreadable in S3 and restores with the key only", async () => {
    const spec = specOf({ slug: "secret-files", volumes: ["data"] });
    const source = volumeName(spec.resource.id, "data");
    await createVolume(source, "echo 'confidential content' > note.txt");
    const key = `acorn/${spec.resource.id}/policy/run.tar.enc`;
    const encryptionKey = encodeBackupKey(crypto.getRandomValues(new Uint8Array(32)));
    await runner(
      {
        from: { kind: "source", subject: { spec, target: { kind: "volume", volume: "data" } } },
        to: { kind: "object", object: { destination: settings, key } },
        encryptionKey,
      },
      ctx()
    );
    const stored = await new Bun.S3Client({ ...settings, virtualHostedStyle: false }).file(key).text();
    expect(stored).not.toContain("confidential content");
    expect(stored.startsWith("ACBK")).toBe(true);

    const restore = (withKey: string | undefined) =>
      runner(
        {
          from: { kind: "object", object: { destination: settings, key } },
          to: { kind: "source", subject: { spec, target: { kind: "volume", volume: "copy" } } },
          ...(withKey ? { encryptionKey: withKey } : {}),
        },
        ctx()
      );
    await expect(restore(encodeBackupKey(crypto.getRandomValues(new Uint8Array(32))))).rejects.toMatchObject({
      code: "RESTORE_FAILED",
    });
    await restore(encryptionKey);
    expect(await volumeDigest(volumeName(spec.resource.id, "copy"))).toBe(await volumeDigest(source));
  }, 120_000);

  test("a missing volume fails with BACKUP_FAILED instead of an empty archive", async () => {
    const spec = specOf({ slug: "absent", volumes: ["data"] });
    await expect(
      runner(
        {
          from: { kind: "source", subject: { spec, target: { kind: "volume", volume: "data" } } },
          to: { kind: "object", object: { destination: settings, key: "never.tar" } },
        },
        ctx()
      )
    ).rejects.toMatchObject({ code: "BACKUP_FAILED" });
    expect(await createS3Destination(settings).list("never")).toEqual([]);
  }, 60_000);
});

describe.skipIf(!available)("postgres backups (NTA-28)", () => {
  test("pg_dump of a database restores into another database", async () => {
    const production = specOf({ slug: "db", environment: "production", volumes: ["data"] });
    const target = specOf({ slug: "db", environment: "staging", volumes: ["data"] });
    const [from, to] = await Promise.all([startPostgres(production, PASSWORD), startPostgres(target, PASSWORD)]);
    await psql(
      from,
      "create table orders (id int primary key, item text); insert into orders values (1, 'acorn'), (2, 'oak');"
    );
    await psql(
      to,
      "create table leftovers (id int); create table orders (id int, item text); insert into orders values (9, 'stale');"
    );

    const destination = { kind: "local", path: localRoot } as const;
    const key = `${production.resource.id}/policy/run.dump`;
    const { sizeBytes } = await runner(
      {
        from: { kind: "source", subject: { spec: production, target: { kind: "postgres" }, password: PASSWORD } },
        to: { kind: "object", object: { destination, key } },
      },
      ctx()
    );
    expect(sizeBytes).toBeGreaterThan(0);
    // The custom format of pg_dump starts with its magic.
    expect(new TextDecoder().decode((await Bun.file(join(localRoot, key)).bytes()).subarray(0, 5))).toBe("PGDMP");

    await runner(
      {
        from: { kind: "object", object: { destination, key } },
        to: { kind: "source", subject: { spec: target, target: { kind: "postgres" }, password: PASSWORD } },
      },
      ctx()
    );
    expect(await psql(to, "select id, item from orders order by id;")).toBe("1|acorn\n2|oak");
    // Objects the dump does not hold stay: --clean drops only what it restores.
    expect(await psql(to, "select count(*) from leftovers;")).toBe("0");
  }, 180_000);

  test("a wrong password fails with BACKUP_FAILED, never echoing it", async () => {
    const spec = specOf({ slug: "db", environment: "production", volumes: ["data"] });
    const failure = await runner(
      {
        from: { kind: "source", subject: { spec, target: { kind: "postgres" }, password: "not-the-password" } },
        to: { kind: "object", object: { destination: { kind: "local", path: localRoot }, key: "wrong.dump" } },
      },
      ctx()
    ).catch(error => error);
    expect(failure).toMatchObject({ code: "BACKUP_FAILED" });
    expect(JSON.stringify(failure)).not.toContain("not-the-password");
    expect(JSON.stringify(events)).not.toContain("not-the-password");
  }, 60_000);
});

describe.skipIf(!available)("preview seed from prod-snapshot (NTA-32, criterion 6)", () => {
  test("the preview database holds the production data when its application first starts", async () => {
    const template = specOf({ slug: "shopdb", environment: "production", volumes: ["data"] });
    const preview = { ...specOf({ slug: "shopdb", environment: "pr-7", volumes: ["data"] }) };
    preview.environment = { ...preview.environment, kind: "preview" };
    const app = { ...preview, resource: { ...preview.resource, slug: "web", type: "application" as const } };
    const [production, previewDb] = await Promise.all([
      startPostgres(template, PASSWORD),
      startPostgres(preview, PASSWORD),
    ]);
    await psql(production, "create table customers (name text); insert into customers values ('alice'), ('bob');");

    const policy: SeedPolicy = {
      projectId: preview.project.id,
      resourceSlug: "shopdb",
      source: { kind: "prod-snapshot" },
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    let state: "free" | "seeded" = "free";
    const seeder = createPreviewSeeder({
      policyFor: async () => policy,
      claim: async () => (state === "seeded" ? "seeded" : "claimed"),
      release: async (_environmentId, outcome) => {
        if (outcome === "seeded") state = "seeded";
      },
      // What the control plane gives the seeder: a source to source transfer on the node.
      restore: async (_input, seedCtx) => {
        await runner(
          {
            from: { kind: "source", subject: { spec: template, target: { kind: "postgres" }, password: PASSWORD } },
            to: { kind: "source", subject: { spec: preview, target: { kind: "postgres" }, password: PASSWORD } },
          },
          { signal: seedCtx.signal, emit: event => seedCtx.log.write(event.message) }
        );
      },
    });
    const log = { write: () => undefined };
    // The database's own deployment is not seeded; the application's first one is, before it starts.
    expect(
      await seeder.ensureSeeded({ deploymentId: "d1", spec: preview }, { signal: new AbortController().signal, log })
    ).toBe("skipped");
    expect(
      await seeder.ensureSeeded({ deploymentId: "d2", spec: app }, { signal: new AbortController().signal, log })
    ).toBe("seeded");

    // The application starts only now, and reads the data on its first launch.
    const firstLaunch = await docker([
      "run",
      "--rm",
      "--label",
      `re.neotamia.acorn.test.lotad=${RUN_ID}`,
      "--network",
      NETWORK,
      "--env",
      `PGPASSWORD=${PASSWORD}`,
      template.services[0]?.image.ref ?? "",
      "psql",
      "--host=shopdb.pr-7",
      "--username=postgres",
      "--tuples-only",
      "--no-align",
      "--command=select string_agg(name, ',' order by name) from customers",
    ]);
    expect(firstLaunch).toBe("alice,bob");
    expect(
      await seeder.ensureSeeded({ deploymentId: "d3", spec: app }, { signal: new AbortController().signal, log })
    ).toBe("skipped");
    expect(await psql(previewDb, "select count(*) from customers;")).toBe("2");
  }, 180_000);
});
