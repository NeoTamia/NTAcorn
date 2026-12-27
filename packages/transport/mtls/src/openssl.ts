import { AcornError } from "@neotamia/ntacorn-contracts";
import { subjectAltName, subjectArg } from "./names";

// The openssl CLI behind the CA (M2-C): argument lists are built by pure functions, so the unit
// tests check them without running openssl. Private keys reach openssl on its standard input
// (`/dev/stdin`, Linux and macOS) or from the CA directory, never from a temporary file. The
// arguments need OpenSSL 3.0 or later (`req -addext`, `ca -subj`).

/** `/dev/stdin` as an input path: the key or CSR is piped, never written to a temporary file. */
export const STDIN = "/dev/stdin";

export interface CaCertificateArgs {
  keyPath: string;
  commonName: string;
  days: number;
}

/** Self-signed CA certificate on stdout: CA only (pathlen 0), signs certificates and CRLs. */
export function caCertificateArgs(input: CaCertificateArgs): string[] {
  return [
    "req",
    "-x509",
    "-new",
    "-key",
    input.keyPath,
    "-sha256",
    "-days",
    String(input.days),
    "-subj",
    subjectArg(input.commonName),
    "-addext",
    "basicConstraints=critical,CA:TRUE,pathlen:0",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-addext",
    "subjectKeyIdentifier=hash",
  ];
}

/** CSR on stdout for the key read on stdin. The SANs are informative: the CA sets its own. */
export function csrArgs(input: { subject: string; sans: readonly string[] }): string[] {
  return [
    "req",
    "-new",
    "-key",
    STDIN,
    "-sha256",
    "-subj",
    subjectArg(input.subject),
    ...(input.sans.length > 0 ? ["-addext", `subjectAltName=${subjectAltName(input.sans)}`] : []),
  ];
}

/** Checks the self-signature of the CSR read on stdin. */
export const verifyCsrArgs = (): string[] => ["req", "-verify", "-noout", "-in", STDIN];

/** Prints the public key (SPKI PEM) of the CSR read on stdin. */
export const csrPublicKeyArgs = (): string[] => ["req", "-noout", "-pubkey", "-in", STDIN];

export interface SignArgs {
  caCertificatePath: string;
  caKeyPath: string;
  /** CA_CONFIG, written to the directory openssl runs in with the database and serial files. */
  configPath: string;
  extensionsPath: string;
  subject: string;
  notBefore: Date;
  notAfter: Date;
}

/** `YYYYMMDDHHMMSSZ`, the time format of `openssl ca -startdate` and `-enddate`. */
export const opensslTime = (date: Date): string => `${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;

/**
 * Throwaway configuration of `openssl ca`, relative to the directory openssl runs in, which holds an
 * empty `index.txt` and the `serial` file. Relative paths keep a temporary directory name out of
 * openssl's `$` expansion. `ca` rather than `x509 -req`: OpenSSL 3.0 only sets an explicit notBefore
 * there (`x509 -not_before` needs 3.4). The policy keeps the CN only; no CSR extension is copied.
 */
export const CA_CONFIG = [
  "[ca]",
  "default_ca = acorn_ca",
  "[acorn_ca]",
  "database = ./index.txt",
  "serial = ./serial",
  "new_certs_dir = .",
  "policy = acorn_policy",
  "unique_subject = no",
  "copy_extensions = none",
  "[acorn_policy]",
  "commonName = supplied",
  "",
].join("\n");

/**
 * Signs the CSR read on stdin with `openssl ca`. `-subj` replaces the subject the CSR asks for and
 * no extension is copied from it: the CA alone decides what it certifies. The validity is explicit,
 * so the CA can backdate notBefore against clock skew between nodes.
 */
export function signArgs(input: SignArgs): string[] {
  return [
    "ca",
    "-batch",
    "-notext",
    "-config",
    input.configPath,
    "-in",
    STDIN,
    "-cert",
    input.caCertificatePath,
    "-keyfile",
    input.caKeyPath,
    "-md",
    "sha256",
    "-subj",
    subjectArg(input.subject),
    "-startdate",
    opensslTime(input.notBefore),
    "-enddate",
    opensslTime(input.notAfter),
    "-extfile",
    input.extensionsPath,
  ];
}

/**
 * Extensions of a leaf certificate. A server certificate is only good for serverAuth and a client
 * one for clientAuth, so an agent certificate can never authenticate as the control plane.
 */
export function leafExtensions(input: { usage: "server" | "client"; sans: readonly string[] }): string {
  const lines = [
    "basicConstraints=critical,CA:FALSE",
    "keyUsage=critical,digitalSignature",
    `extendedKeyUsage=${input.usage === "server" ? "serverAuth" : "clientAuth"}`,
    "subjectKeyIdentifier=hash",
    "authorityKeyIdentifier=keyid",
  ];
  if (input.sans.length > 0) lines.push(`subjectAltName=${subjectAltName(input.sans)}`);
  return `${lines.join("\n")}\n`;
}

/** Runs openssl and returns its standard output. Its stderr stays out of the error message. */
export async function runOpenssl(binary: string, args: string[], stdin?: string, cwd?: string): Promise<string> {
  let child: Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
  try {
    child = Bun.spawn([binary, ...args], {
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      ...(cwd === undefined ? {} : { cwd }),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    throw new AcornError("INTERNAL_ERROR", "The openssl CLI is not available");
  }
  const [stdout, , exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0)
    throw new AcornError("INTERNAL_ERROR", `openssl ${args[0] ?? ""} failed`, { exitCode, command: args[0] ?? "" });
  return stdout;
}
