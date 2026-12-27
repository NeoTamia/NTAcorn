import { AcornError, LABELS, MANUAL_CERTIFICATE_DIR, manualCertificatePaths } from "@neotamia/ntacorn-contracts";

// Installs manual certificates where acorn-caddy reads them (M5-L), through the Docker Engine API
// the agent already holds: the files go into the edge container with `PUT /containers/:id/archive`
// (the volume mounted on MANUAL_CERTIFICATE_DIR), so neither the agent nor the API mounts it.
//
// Caddy loads `tls <cert> <key>` files when its configuration loads, and caddy-docker-proxy only
// pushes a configuration whose labels changed: replacing a served certificate therefore forces a
// reload of the unchanged configuration through Caddy's admin API, inside the container
// (`Cache-Control: must-revalidate`). Caddy keeps serving the old configuration if the new one
// fails, and the script then puts the previous files back, so a bad pair never stays referenced:
// Caddy would refuse every later configuration of the edge while a label names unreadable files.

const DEFAULT_SOCKET = "/var/run/docker.sock";
const REQUEST_TIMEOUT_MS = 10_000;
const EXEC_TIMEOUT_MS = 30_000;
const EXEC_POLL_MS = 100;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Owner read and write only: the key never leaves root of the edge container. */
const FILE_MODE = 0o600;

/** Exit codes of the swap script, to name what failed without reading its output. */
const SWAP_EXIT = { noDirectory: 10, backup: 11, swap: 12, reloadRefused: 13 } as const;

// $1 directory, $2 certificate id, $3 "reload" when a label already serves the certificate.
const SWAP_SCRIPT = `
set -u
cd "$1" || exit ${SWAP_EXIT.noDirectory}
id="$2"
for ext in crt key; do
  if [ -f "$id.$ext" ]; then cp -p "$id.$ext" "$id.$ext.old" || exit ${SWAP_EXIT.backup}; fi
done
mv -f "$id.crt.new" "$id.crt" && mv -f "$id.key.new" "$id.key" || exit ${SWAP_EXIT.swap}
reload() {
  config="$(mktemp)" || return 1
  wget -q -O "$config" http://127.0.0.1:2019/config/ &&
    wget -q -O /dev/null --header "Content-Type: application/json" --header "Cache-Control: must-revalidate" \\
      --post-file "$config" http://127.0.0.1:2019/load
  status=$?
  rm -f "$config"
  return $status
}
if [ "$3" != "reload" ] || reload; then
  rm -f "$id.crt.old" "$id.key.old"
  exit 0
fi
if [ -f "$id.crt.old" ]; then
  mv -f "$id.crt.old" "$id.crt"
  mv -f "$id.key.old" "$id.key"
else
  rm -f "$id.crt" "$id.key"
fi
reload
exit ${SWAP_EXIT.reloadRefused}
`;

export interface ManualCertificateInstallerOptions {
  /** ACORN_DOCKER_SOCKET. Default /var/run/docker.sock. */
  socketPath?: string | undefined;
  /** The edge container, acorn-caddy by default on a node. */
  edgeContainer: string;
  /** How long the swap and the reload may take. Default 30 s. */
  timeoutMs?: number | undefined;
}

export interface ManualCertificateInstaller {
  /** Writes (or replaces) the pair; a certificate already served is reloaded without restarting Caddy. */
  install(certificateId: string, pems: { certificatePem: string; keyPem: string }): Promise<void>;
  /** CONFIG_CONFLICT while a container label still serves it: Caddy could no longer load its config. */
  remove(certificateId: string): Promise<void>;
  /**
   * Managed containers whose `tls` label (`caddy.tls`, `caddy_<n>.tls`, as labels.ts writes it)
   * names the certificate's files. Any other label is ignored (security review L13): the custom
   * label allowlist lets a header value name a path, which would keep another tenant's certificate.
   */
  servedBy(certificateId: string): Promise<string[]>;
}

/** A NUL-terminated octal field of `length` bytes. */
const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0");

/** One regular file of a ustar archive: a 512-byte header, then the content padded to 512 bytes. */
function tarEntry(name: string, content: Uint8Array, mode: number, mtime: number): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(512);
  const write = (offset: number, length: number, value: string) => {
    header.set(new TextEncoder().encode(value).subarray(0, length), offset);
  };
  write(0, 100, name);
  write(100, 8, octal(mode, 8));
  write(108, 8, octal(0, 8));
  write(116, 8, octal(0, 8));
  write(124, 12, octal(content.length, 12));
  write(136, 12, octal(mtime, 12));
  write(148, 8, " ".repeat(8));
  write(156, 1, "0");
  write(257, 6, "ustar\0");
  write(263, 2, "00");
  write(265, 32, "root");
  write(297, 32, "root");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(148, 8, `${octal(checksum, 7)}\0`);
  const padded = new Uint8Array(Math.ceil(content.length / 512) * 512);
  padded.set(content);
  const entry = new Uint8Array(512 + padded.length);
  entry.set(header);
  entry.set(padded, 512);
  return entry;
}

/** A ustar archive of regular files, ended by two empty blocks. */
export function tarArchive(
  files: { name: string; content: string; mode: number }[],
  mtime = 0
): Uint8Array<ArrayBuffer> {
  const entries = files.map(file => tarEntry(file.name, new TextEncoder().encode(file.content), file.mode, mtime));
  const size = entries.reduce((total, entry) => total + entry.length, 1024);
  const archive = new Uint8Array(size);
  let offset = 0;
  for (const entry of entries) {
    archive.set(entry, offset);
    offset += entry.length;
  }
  return archive;
}

/** The id names files in the edge container: nothing but a UUID gets there. */
function checkedId(certificateId: string): string {
  if (!ID.test(certificateId)) throw new AcornError("VALIDATION_ERROR", "Invalid certificate id");
  return certificateId;
}

/** The `tls` key of a site, the only one that loads a manual certificate. */
const TLS_LABEL = /^caddy(?:_\d+)?\.tls$/;

interface ContainerSummary {
  Names?: string[];
  Labels?: Record<string, string> | null;
}

export function createManualCertificateInstaller(
  options: ManualCertificateInstallerOptions
): ManualCertificateInstaller {
  const socketPath = options.socketPath ?? DEFAULT_SOCKET;
  const edge = encodeURIComponent(options.edgeContainer);
  const timeoutMs = options.timeoutMs ?? EXEC_TIMEOUT_MS;
  const unavailable = (detail: string) =>
    new AcornError("EDGE_UNAVAILABLE", `The edge container ${options.edgeContainer} ${detail}`);

  async function engine(
    path: string,
    init: { method?: string; json?: unknown; body?: Uint8Array<ArrayBuffer>; contentType?: string } = {}
  ): Promise<Response> {
    const body = init.json === undefined ? init.body : JSON.stringify(init.json);
    const contentType = init.json === undefined ? init.contentType : "application/json";
    try {
      return await fetch(`http://docker${path}`, {
        method: init.method ?? "GET",
        unix: socketPath,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(body === undefined ? {} : { body }),
        ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
      });
    } catch {
      throw new AcornError("RUNTIME_UNAVAILABLE", "The Docker engine does not answer");
    }
  }

  async function expectOk(response: Response, what: string): Promise<Response> {
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) throw unavailable("does not exist");
    if (response.status === 409) throw unavailable("is not running");
    throw unavailable(`refused to ${what} (Docker answered ${response.status})`);
  }

  /** Runs a command in the edge container and returns its exit code. */
  async function exec(cmd: string[]): Promise<number> {
    const created = await expectOk(
      await engine(`/containers/${edge}/exec`, {
        method: "POST",
        json: { Cmd: cmd, AttachStdout: false, AttachStderr: false, Tty: false },
      }),
      "run a command"
    );
    const { Id: id } = (await created.json()) as { Id?: unknown };
    if (typeof id !== "string") throw unavailable("gave no exec id");
    await expectOk(
      await engine(`/exec/${id}/start`, { method: "POST", json: { Detach: true, Tty: false } }),
      "start a command"
    );
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // Sequential by nature: each inspection waits for the previous one.
      // eslint-disable-next-line no-await-in-loop
      const inspected = await expectOk(await engine(`/exec/${id}/json`), "inspect a command");
      // eslint-disable-next-line no-await-in-loop
      const state = (await inspected.json()) as { Running?: unknown; ExitCode?: unknown };
      if (state.Running === false) return typeof state.ExitCode === "number" ? state.ExitCode : -1;
      if (Date.now() > deadline) throw unavailable("did not finish the certificate swap in time");
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(EXEC_POLL_MS);
    }
  }

  async function servedBy(certificateId: string): Promise<string[]> {
    const { certificate, key } = manualCertificatePaths(checkedId(certificateId));
    const response = await expectOk(await engine("/containers/json?all=true"), "list the containers");
    const containers = (await response.json()) as ContainerSummary[];
    return containers
      .filter(container => {
        const labels = container.Labels ?? {};
        if (labels[LABELS.managed] !== "true") return false;
        return Object.entries(labels).some(([label, value]) => {
          if (!TLS_LABEL.test(label)) return false;
          const files = value.trim().split(/\s+/);
          return files.includes(certificate) || files.includes(key);
        });
      })
      .map(container => (container.Names?.[0] ?? "").replace(/^\//, ""));
  }

  return {
    servedBy,
    async install(certificateId, pems) {
      const id = checkedId(certificateId);
      const served = (await servedBy(id)).length > 0;
      if ((await exec(["sh", "-c", 'mkdir -p "$1" && chmod 700 "$1"', "sh", MANUAL_CERTIFICATE_DIR])) !== 0)
        throw unavailable(`cannot create ${MANUAL_CERTIFICATE_DIR}`);
      const archive = tarArchive(
        [
          { name: `${id}.crt.new`, content: pems.certificatePem, mode: FILE_MODE },
          { name: `${id}.key.new`, content: pems.keyPem, mode: FILE_MODE },
        ],
        Math.floor(Date.now() / 1000)
      );
      await expectOk(
        await engine(`/containers/${edge}/archive?path=${encodeURIComponent(MANUAL_CERTIFICATE_DIR)}`, {
          method: "PUT",
          body: archive,
          contentType: "application/x-tar",
        }),
        "receive the certificate files"
      );
      const code = await exec(["sh", "-c", SWAP_SCRIPT, "sh", MANUAL_CERTIFICATE_DIR, id, served ? "reload" : "keep"]);
      if (code === SWAP_EXIT.reloadRefused)
        throw new AcornError("CERTIFICATE_INVALID", "Caddy refused the certificate; the previous one is still served");
      if (code !== 0) throw unavailable(`could not write the certificate files (exit ${code})`);
    },
    async remove(certificateId) {
      const id = checkedId(certificateId);
      const served = await servedBy(id);
      if (served.length > 0)
        throw new AcornError(
          "CONFIG_CONFLICT",
          `The certificate is still served by ${served.length} container(s): change the domain's TLS strategy and redeploy first`
        );
      const code = await exec([
        "sh",
        "-c",
        'cd "$1" 2>/dev/null || exit 0; rm -f "$2.crt" "$2.key" "$2.crt.new" "$2.key.new" "$2.crt.old" "$2.key.old"',
        "sh",
        MANUAL_CERTIFICATE_DIR,
        id,
      ]);
      if (code !== 0) throw unavailable(`could not remove the certificate files (exit ${code})`);
    },
  };
}
