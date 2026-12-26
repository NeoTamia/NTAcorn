// A throwaway S3-compatible server for the integration tests (spec M5 3.1): the image pinned by
// digest, the S3 port published on 127.0.0.1 only, a labelled container removed by `stop()`.
// Docker is shared with other projects, so a test only ever removes the container it started.
//
// MinIO stopped publishing its community images (the tags are gone from Docker Hub), so this helper
// runs Adobe S3Mock instead: it creates its buckets from an environment variable and accepts any
// credentials. The `startMinio` name and its options stay for the lots that already use them.

/** Adobe S3Mock 5.2.3 (multi-arch index). */
export const MINIO_IMAGE = "adobe/s3mock:5.2.3@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92";
/** Label of every container this helper starts, valued with its run id. */
export const MINIO_TEST_LABEL = "re.neotamia.acorn.test.minio";

export interface MinioOptions {
  /** Host port of the S3 API, on 127.0.0.1. Default: a free port chosen by Docker. */
  port?: number | undefined;
  /** Ignored: S3Mock has no console (kept for the callers written against MinIO). */
  consolePort?: number | undefined;
  /** Buckets created before `startMinio` returns. Default `["acorn-test"]`. */
  buckets?: string[] | undefined;
  /** Container name prefix (a random suffix is added). Default `acorn-test-minio`. */
  name?: string | undefined;
  /** How long to wait for readiness. Default 30 s. */
  timeoutMs?: number | undefined;
}

export interface MinioServer {
  /** `http://127.0.0.1:<port>`: the endpoint of Bun.S3Client (path style). */
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly buckets: string[];
  readonly containerName: string;
  /** Removes the container and its anonymous volume. Idempotent. */
  stop(): Promise<void>;
}

async function docker(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** True when a Docker engine answers: integration tests use `test.skipIf(!(await dockerAvailable()))`. */
export async function dockerAvailable(): Promise<boolean> {
  try {
    return (await docker(["info", "--format", "{{.ServerVersion}}"])).code === 0;
  } catch {
    return false;
  }
}

/** Starts MinIO and creates the buckets. Throws with Docker's message when it cannot. */
export async function startMinio(options: MinioOptions = {}): Promise<MinioServer> {
  const runId = crypto.randomUUID().slice(0, 8);
  const containerName = `${options.name ?? "acorn-test-minio"}-${runId}`;
  const accessKeyId = `acorn${runId}`;
  const secretAccessKey = crypto.randomUUID().replaceAll("-", "");
  const buckets = options.buckets ?? ["acorn-test"];
  const run = await docker([
    "run",
    "--detach",
    "--rm",
    "--name",
    containerName,
    "--label",
    `${MINIO_TEST_LABEL}=${runId}`,
    "--env",
    `COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=${buckets.join(",")}`,
    "--publish",
    `127.0.0.1:${options.port ?? 0}:9090`,
    MINIO_IMAGE,
  ]);
  if (run.code !== 0) throw new Error(`The S3 server did not start: ${run.stderr}`);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    // --rm removes the container and its anonymous /data volume once stopped.
    await docker(["rm", "--force", "--volumes", containerName]);
  };

  try {
    const port = await docker(["port", containerName, "9090/tcp"]);
    const hostPort = /:(\d+)$/m.exec(port.stdout)?.[1];
    if (!hostPort) throw new Error(`The S3 server publishes no port: ${port.stderr}`);
    const endpoint = `http://127.0.0.1:${hostPort}`;
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    // Ready once every bucket answers a HEAD (S3Mock creates them at start).
    for (;;) {
      const statuses = await Promise.all(
        buckets.map(bucket =>
          fetch(`${endpoint}/${bucket}`, { method: "HEAD" }).then(
            response => response.status,
            () => 0
          )
        )
      );
      if (statuses.every(status => status === 200)) break;
      if (Date.now() > deadline) throw new Error("The S3 server did not become ready in time");
      await Bun.sleep(250);
    }
    return { endpoint, accessKeyId, secretAccessKey, region: "us-east-1", buckets, containerName, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
