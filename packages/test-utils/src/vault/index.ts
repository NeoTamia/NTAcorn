// A throwaway HashiCorp Vault in dev mode for the secret integration tests (spec M5 3.2, lot AA, and
// the M5 acceptance): the image pinned by digest, port 8200 published on 127.0.0.1 only, a random
// root token, KV v2 on `secret/` (dev mode's default), and helpers to write secrets and create an
// AppRole. Docker is shared with other projects, so a test only ever removes the container it started.

/** Vault 1.20.4. */
export const VAULT_IMAGE =
  "hashicorp/vault:1.20.4@sha256:268bb80aa9c6d13d65fcfa05c0c268caca068952240a8087291a6ce0b66e3a10";
/** Label of every container this helper starts, valued with its run id. */
export const VAULT_TEST_LABEL = "re.neotamia.acorn.test.vault";

export interface VaultOptions {
  /** Host port of the API, on 127.0.0.1. Default: a free port chosen by Docker. */
  port?: number | undefined;
  /** Container name prefix (a random suffix is added). Default `acorn-test-vault`. */
  name?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface VaultServer {
  /** `http://127.0.0.1:<port>`. */
  readonly address: string;
  readonly rootToken: string;
  readonly containerName: string;
  /** Writes a KV v2 secret (a new version) as the root token; returns its version. */
  write(path: string, data: Record<string, string>, mount?: string): Promise<number>;
  /** Enables AppRole (once), with a role reading `secret/data/<pathPrefix>*`; returns its credentials. */
  approle(role: string, pathPrefix?: string): Promise<{ roleId: string; secretId: string }>;
  /** Removes the container. Idempotent. */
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

/** Starts Vault in dev mode. Throws with Docker's message when it cannot. */
export async function startVault(options: VaultOptions = {}): Promise<VaultServer> {
  const runId = crypto.randomUUID().slice(0, 8);
  const containerName = `${options.name ?? "acorn-test-vault"}-${runId}`;
  const rootToken = `root-${crypto.randomUUID()}`;
  const run = await docker([
    "run",
    "--detach",
    "--rm",
    "--name",
    containerName,
    "--label",
    `${VAULT_TEST_LABEL}=${runId}`,
    "--cap-add",
    "IPC_LOCK",
    "--env",
    `VAULT_DEV_ROOT_TOKEN_ID=${rootToken}`,
    "--env",
    "VAULT_DEV_LISTEN_ADDRESS=0.0.0.0:8200",
    "--publish",
    `127.0.0.1:${options.port ?? 0}:8200`,
    VAULT_IMAGE,
  ]);
  if (run.code !== 0) throw new Error(`Vault did not start: ${run.stderr}`);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await docker(["rm", "--force", "--volumes", containerName]);
  };

  try {
    const port = await docker(["port", containerName, "8200/tcp"]);
    const hostPort = /:(\d+)$/m.exec(port.stdout)?.[1];
    if (!hostPort) throw new Error(`Vault publishes no port: ${port.stderr}`);
    const address = `http://127.0.0.1:${hostPort}`;
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- polls until ready
      const ready = await fetch(`${address}/v1/sys/health`).then(
        response => response.status === 200,
        () => false
      );
      if (ready) break;
      if (Date.now() > deadline) throw new Error("Vault did not become ready in time");
      // oxlint-disable-next-line no-await-in-loop -- polls until ready
      await Bun.sleep(200);
    }

    const call = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(`${address}/v1/${path}`, {
        method,
        headers: { "x-vault-token": rootToken, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`Vault ${method} ${path} answered ${response.status}`);
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };
    let approleEnabled = false;

    return {
      address,
      rootToken,
      containerName,
      async write(path, data, mount = "secret") {
        const answer = await call("POST", `${mount}/data/${path}`, { data });
        return Number((answer.data as { version?: number } | undefined)?.version);
      },
      async approle(role, pathPrefix = "") {
        if (!approleEnabled) {
          await call("POST", "sys/auth/approle", { type: "approle" });
          approleEnabled = true;
        }
        await call("PUT", `sys/policies/acl/${role}`, {
          policy: `path "secret/data/${pathPrefix}*" { capabilities = ["read"] }`,
        });
        await call("POST", `auth/approle/role/${role}`, { token_policies: [role], token_ttl: "10m" });
        const roleId = (await call("GET", `auth/approle/role/${role}/role-id`)).data as { role_id: string };
        const secretId = (await call("POST", `auth/approle/role/${role}/secret-id`)).data as { secret_id: string };
        return { roleId: roleId.role_id, secretId: secretId.secret_id };
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
