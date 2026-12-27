import { createPublicKey, generateKeyPair, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  AcornError,
  CA_CERTIFICATE_DAYS,
  LEAF_CERTIFICATE_DAYS,
  type CertificateAuthority,
} from "@neotamia/ntacorn-contracts";
import { certificateFingerprint, certificateMatchesKey, inspectCertificate } from "./certificate";
import { assertSubject, sanEntry } from "./names";
import {
  CA_CONFIG,
  caCertificateArgs,
  csrArgs,
  csrPublicKeyArgs,
  leafExtensions,
  runOpenssl,
  signArgs,
  verifyCsrArgs,
} from "./openssl";

const generateKeyPairAsync = promisify(generateKeyPair);
const MAX_LEAF_DAYS = 3_650;
const DAY_MS = 86_400_000;
/**
 * Issued certificates start this long before their signature, so a node whose clock runs a little
 * behind the control plane's accepts a fresh certificate. Their expiry still counts from now.
 */
export const CERTIFICATE_BACKDATE_MS = 5 * 60_000;

/** Fresh ECDSA P-256 private key, PKCS#8 PEM. */
export async function generateEcKey(): Promise<string> {
  const { privateKey } = await generateKeyPairAsync("ec", {
    namedCurve: "P-256",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return privateKey;
}

export interface CsrOptions {
  /** CN, `agent:<slug>` for an agent (agentSubject). */
  subject: string;
  /** DNS names or IP addresses, the host of the agent endpoint (endpointSan). */
  sans: string[];
  openssl?: string | undefined;
}

/** A fresh ECDSA P-256 key and its CSR. The key is piped to openssl and never written to disk. */
export async function createCsr(options: CsrOptions): Promise<{ csrPem: string; keyPem: string }> {
  const keyPem = await generateEcKey();
  const csrPem = await runOpenssl(
    options.openssl ?? "openssl",
    csrArgs({ subject: options.subject, sans: options.sans }),
    keyPem
  );
  return { csrPem, keyPem };
}

export interface OpensslCertificateAuthorityOptions {
  /** ACORN_CA_DIR: holds `ca.key` and `ca.pem`, created on the first ensure() in mode 0700. */
  dir: string;
  /** openssl binary. Default `openssl` from PATH. */
  openssl?: string | undefined;
  /** CN of the CA certificate. Default `NTAcorn instance CA`. */
  commonName?: string | undefined;
  /** Validity of issueClient certificates. Default LEAF_CERTIFICATE_DAYS. */
  clientDays?: number | undefined;
}

export interface OpensslCertificateAuthority extends CertificateAuthority {
  /** Paths of the CA files, for diagnostics. */
  readonly paths: { key: string; certificate: string };
}

/**
 * M2-C: agent keys are ECDSA P-256 (security review L6). The CSR's own key is checked, so an agent
 * cannot get an RSA, Ed25519 or other-curve key certified by the instance CA.
 */
function isEcdsaP256(publicKeyPem: string): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  } catch {
    return false;
  }
}

function assertDays(days: number): number {
  if (!Number.isInteger(days) || days < 1 || days > MAX_LEAF_DAYS)
    throw new AcornError("VALIDATION_ERROR", `A certificate is valid 1 to ${MAX_LEAF_DAYS} days`);
  return days;
}

/** Random positive 128-bit serial in hex, the `openssl ca` serial file (RFC 5280: at most 20 octets). */
function randomSerial(): string {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] ?? 0) & 0x7f;
  return bytes.toString("hex");
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const isExists = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";

/**
 * CertificateAuthority port on the openssl CLI (M2-C): an ECDSA P-256 CA valid CA_CERTIFICATE_DAYS,
 * created on the first ensure() with its files in mode 0600. Files are created exclusively (`wx`),
 * so two processes starting together never overwrite each other's CA: the loser reads the winner's.
 */
export function createOpensslCertificateAuthority(
  options: OpensslCertificateAuthorityOptions
): OpensslCertificateAuthority {
  const openssl = options.openssl ?? "openssl";
  const commonName = assertSubject(options.commonName ?? "NTAcorn instance CA");
  const clientDays = assertDays(options.clientDays ?? LEAF_CERTIFICATE_DAYS);
  const paths = { key: join(options.dir, "ca.key"), certificate: join(options.dir, "ca.pem") };
  let ready: Promise<{ caCertificatePem: string }> | undefined;

  async function load(attempt = 0): Promise<{ caCertificatePem: string }> {
    await mkdir(options.dir, { recursive: true, mode: 0o700 });
    let keyPem = await readIfPresent(paths.key);
    const certificatePem = await readIfPresent(paths.certificate);
    try {
      if (keyPem === undefined) {
        if (certificatePem !== undefined)
          throw new AcornError("INTERNAL_ERROR", "The CA directory holds a certificate without its key");
        keyPem = await generateEcKey();
        await writeFile(paths.key, keyPem, { mode: 0o600, flag: "wx" });
      }
      if (certificatePem === undefined) {
        // A key without a certificate is a creation interrupted before its second file: resume it.
        const created = await runOpenssl(
          openssl,
          caCertificateArgs({ keyPath: paths.key, commonName, days: CA_CERTIFICATE_DAYS })
        );
        await writeFile(paths.certificate, created, { mode: 0o600, flag: "wx" });
        return { caCertificatePem: created };
      }
    } catch (error) {
      if (isExists(error) && attempt === 0) return load(1);
      throw error;
    }
    if (!inspectCertificate(certificatePem).isCa || !certificateMatchesKey(certificatePem, keyPem))
      throw new AcornError("INTERNAL_ERROR", "The CA directory holds a certificate and key that do not match");
    await Promise.all([chmod(paths.key, 0o600), chmod(paths.certificate, 0o600)]);
    return { caCertificatePem: certificatePem };
  }

  const ensure = (): Promise<{ caCertificatePem: string }> =>
    (ready ??= load().catch((error: unknown) => {
      ready = undefined;
      throw error;
    }));

  /** Signs a CSR whose self-signature openssl verified, in a throwaway `openssl ca` directory. */
  async function sign(
    csrPem: string,
    input: { subject: string; sans: string[]; days: number; usage: "server" | "client" }
  ): Promise<string> {
    await ensure();
    const work = await mkdtemp(join(tmpdir(), "acorn-ca-"));
    try {
      const configPath = join(work, "ca.cnf");
      const extensionsPath = join(work, "extensions.cnf");
      await Promise.all([
        writeFile(configPath, CA_CONFIG, { mode: 0o600 }),
        writeFile(join(work, "index.txt"), "", { mode: 0o600 }),
        writeFile(join(work, "serial"), `${randomSerial()}\n`, { mode: 0o600 }),
        writeFile(extensionsPath, leafExtensions({ usage: input.usage, sans: input.sans }), { mode: 0o600 }),
      ]);
      // Whole seconds, as stored in the certificate.
      const now = Math.floor(Date.now() / 1000) * 1000;
      const certificatePem = await runOpenssl(
        openssl,
        signArgs({
          caCertificatePath: paths.certificate,
          caKeyPath: paths.key,
          configPath,
          extensionsPath,
          subject: input.subject,
          notBefore: new Date(now - CERTIFICATE_BACKDATE_MS),
          notAfter: new Date(now + input.days * DAY_MS),
        }),
        csrPem,
        work
      );
      // Safety net for an openssl that would ignore `-subj` on `ca`.
      const issued = inspectCertificate(certificatePem);
      if (issued.subject !== input.subject)
        throw new AcornError("INTERNAL_ERROR", "openssl did not apply the certificate subject");
      return certificatePem;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  return {
    paths,
    ensure,

    async signCsr(csrPem, signOptions) {
      const subject = assertSubject(signOptions.subject);
      for (const value of signOptions.sans) sanEntry(value);
      if (signOptions.sans.length === 0) throw new AcornError("VALIDATION_ERROR", "A server certificate needs a SAN");
      const days = assertDays(signOptions.days);
      if (!csrPem.includes("-----BEGIN CERTIFICATE REQUEST-----"))
        throw new AcornError("VALIDATION_ERROR", "Not a PEM certificate signing request");
      let publicKeyPem: string;
      try {
        await runOpenssl(openssl, verifyCsrArgs(), csrPem);
        publicKeyPem = await runOpenssl(openssl, csrPublicKeyArgs(), csrPem);
      } catch {
        throw new AcornError("VALIDATION_ERROR", "The certificate signing request is invalid");
      }
      if (!isEcdsaP256(publicKeyPem))
        throw new AcornError("VALIDATION_ERROR", "The certificate signing request must hold an ECDSA P-256 key");
      return sign(csrPem, { subject, sans: signOptions.sans, days, usage: "server" });
    },

    async issueClient(subject) {
      assertSubject(subject);
      const keyPem = await generateEcKey();
      const csrPem = await runOpenssl(openssl, csrArgs({ subject, sans: [] }), keyPem);
      const certificatePem = await sign(csrPem, { subject, sans: [], days: clientDays, usage: "client" });
      return { certificatePem, keyPem };
    },

    fingerprint: certificateFingerprint,
    notAfter: certificatePem => inspectCertificate(certificatePem).notAfter,
  };
}
