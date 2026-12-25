import { AcornError } from "@neotamia/ntacorn-contracts";
import { subjectAltName, subjectArg } from "./names";

// The openssl CLI behind the CA (M2-C): argument lists are built by pure functions, so the unit
// tests check them without running openssl. Private keys reach openssl on its standard input
// (`/dev/stdin`, Linux and macOS) or from the CA directory, never from a temporary file. The
// arguments need OpenSSL 3.0 or later (`req -addext`, `x509 -req -subj`).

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

export interface SignArgs {
  caCertificatePath: string;
  caKeyPath: string;
  extensionsPath: string;
  subject: string;
  days: number;
  /** `0x` and hex digits, random and positive. */
  serial: string;
}

/**
 * Signs the CSR read on stdin. `-subj` replaces the subject the CSR asks for and `x509` copies no
 * extension from it (`-copy_extensions none` by default): the CA alone decides what it certifies.
 */
export function signArgs(input: SignArgs): string[] {
  return [
    "x509",
    "-req",
    "-in",
    STDIN,
    "-CA",
    input.caCertificatePath,
    "-CAkey",
    input.caKeyPath,
    "-set_serial",
    input.serial,
    "-days",
    String(input.days),
    "-sha256",
    "-subj",
    subjectArg(input.subject),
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
export async function runOpenssl(binary: string, args: string[], stdin?: string): Promise<string> {
  let child: Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
  try {
    child = Bun.spawn([binary, ...args], {
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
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
