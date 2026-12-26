import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MINIO_TEST_LABEL, dockerAvailable, startMinio, type MinioServer } from "@/minio/index";

// The MinIO helper against a real container (spec M5 3.1): Bun.S3Client round trip, then cleanup.
// TEST_MINIO_PORT and TEST_MINIO_CONSOLE_PORT pin the host ports (S7: 18700 and 18701).

const available = await dockerAvailable();
const port = process.env.TEST_MINIO_PORT ? Number(process.env.TEST_MINIO_PORT) : undefined;
const consolePort = process.env.TEST_MINIO_CONSOLE_PORT ? Number(process.env.TEST_MINIO_CONSOLE_PORT) : undefined;

describe.skipIf(!available)("startMinio", () => {
  let minio: MinioServer;

  beforeAll(async () => {
    minio = await startMinio({ port, consolePort, buckets: ["acorn-backups"] });
  }, 120_000);

  afterAll(async () => {
    await minio?.stop();
  });

  test("serves a bucket that Bun.S3Client writes, lists, reads and deletes", async () => {
    const client = new Bun.S3Client({
      endpoint: minio.endpoint,
      accessKeyId: minio.accessKeyId,
      secretAccessKey: minio.secretAccessKey,
      region: minio.region,
      bucket: "acorn-backups",
    });
    await client.write("resource/policy/run.tar", "volume content");
    const listed = await client.list({ prefix: "resource/" });
    expect(listed.contents?.map(entry => entry.key)).toEqual(["resource/policy/run.tar"]);
    expect(await client.file("resource/policy/run.tar").text()).toBe("volume content");
    await client.delete("resource/policy/run.tar");
    expect(await client.file("resource/policy/run.tar").exists()).toBe(false);
    if (port !== undefined) expect(minio.endpoint).toBe(`http://127.0.0.1:${port}`);
  });

  test("stop removes its own labelled container", async () => {
    const list = async () => {
      const filter = ["--filter", `name=${minio.containerName}`, "--filter", `label=${MINIO_TEST_LABEL}`];
      const child = Bun.spawn(["docker", "ps", "--all", "--quiet", ...filter], { stdout: "pipe" });
      return (await new Response(child.stdout).text()).trim();
    };
    expect(await list()).not.toBe("");
    await minio.stop();
    expect(await list()).toBe("");
  });
});
