// A throwaway MinIO for the S3 integration tests (spec M5 3.1): the image pinned by digest, the
// S3 port (and console) published on 127.0.0.1 only, a labelled container removed by `stop()`.
// Docker is shared with other projects, so a test only ever removes the container it started.

/** RELEASE.2025-09-07T16-13-09Z, the last community image; it ships `mc`, used to create buckets. */
export const MINIO_IMAGE =
  "minio/minio:RELEASE.2025-09-07T16-13-09Z@sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e";
/** Label of every container this helper starts, valued with its run id. */
export const MINIO_TEST_LABEL = "re.neotamia.acorn.test.minio";

export interface MinioOptions {
  /** Host port of the S3 API, on 127.0.0.1. Default: a free port chosen by Docker. */
  port?: number | undefined;
  /** Host port of the web console. Default: not published. */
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
  const publish = [
    "--publish",
    `127.0.0.1:${options.port ?? 0}:9000`,
    ...(options.consolePort === undefined ? [] : ["--publish", `127.0.0.1:${options.consolePort}:9001`]),
  ];
  const run = await docker([
    "run",
    "--detach",
    "--rm",
    "--name",
    containerName,
    "--label",
    `${MINIO_TEST_LABEL}=${runId}`,
    "--env",
    `MINIO_ROOT_USER=${accessKeyId}`,
    "--env",
    `MINIO_ROOT_PASSWORD=${secretAccessKey}`,
    ...publish,
    MINIO_IMAGE,
    "server",
    "/data",
    "--console-address",
    ":9001",
  ]);
  if (run.code !== 0) throw new Error(`MinIO did not start: ${run.stderr}`);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    // --rm removes the container and its anonymous /data volume once stopped.
    await docker(["rm", "--force", "--volumes", containerName]);
  };

  try {
    const port = await docker(["port", containerName, "9000/tcp"]);
    const hostPort = /:(\d+)$/m.exec(port.stdout)?.[1];
    if (!hostPort) throw new Error(`MinIO publishes no S3 port: ${port.stderr}`);
    const endpoint = `http://127.0.0.1:${hostPort}`;
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    for (;;) {
      const ready = await fetch(`${endpoint}/minio/health/ready`).then(
        response => response.ok,
        () => false
      );
      if (ready) break;
      if (Date.now() > deadline) throw new Error("MinIO did not become ready in time");
      await Bun.sleep(250);
    }
    const alias = await docker([
      "exec",
      containerName,
      "mc",
      "alias",
      "set",
      "local",
      "http://127.0.0.1:9000",
      accessKeyId,
      secretAccessKey,
    ]);
    if (alias.code !== 0) throw new Error(`mc alias failed: ${alias.stderr}`);
    for (const bucket of buckets) {
      const made = await docker(["exec", containerName, "mc", "mb", "--ignore-existing", `local/${bucket}`]);
      if (made.code !== 0) throw new Error(`mc mb ${bucket} failed: ${made.stderr}`);
    }
    return { endpoint, accessKeyId, secretAccessKey, region: "us-east-1", buckets, containerName, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
