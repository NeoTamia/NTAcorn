import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCsr, createOpensslCertificateAuthority } from "@neotamia/ntacorn-transport-mtls";

// Test instance CA: lot L's CA on the openssl CLI in a temporary directory, removed with its keys.
// It issues the control plane client certificate and signs agent CSRs, as the control plane does.

export const opensslAvailable =
  Bun.spawnSync(["openssl", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

export interface Leaf {
  certificatePem: string;
  keyPem: string;
}

export interface TestCa {
  caPem: string;
  /** A key pair and certificate for `cn`: `client` for the control plane, `server` for an agent. */
  issue(cn: string, usage: "client" | "server", sans?: string[]): Promise<Leaf>;
  /** Signs a CSR as an agent server certificate, with the CN and SANs the CA decides. */
  signCsr(csrPem: string, options: { subject: string; sans: string[]; days?: number }): Promise<string>;
  fingerprint(certificatePem: string): string;
  dispose(): Promise<void>;
}

export async function createTestCa(caName = "NTAcorn test CA"): Promise<TestCa> {
  const dir = await mkdtemp(join(tmpdir(), "acorn-agent-ca-"));
  const ca = createOpensslCertificateAuthority({ dir: join(dir, "ca"), commonName: caName, clientDays: 1 });
  const { caCertificatePem } = await ca.ensure();
  const signCsr: TestCa["signCsr"] = (csrPem, options) =>
    ca.signCsr(csrPem, { subject: options.subject, sans: options.sans, days: options.days ?? 1 });
  return {
    caPem: caCertificatePem,
    async issue(cn, usage, sans = []) {
      if (usage === "client") return ca.issueClient(cn);
      const { csrPem, keyPem } = await createCsr({ subject: cn, sans });
      return { certificatePem: await signCsr(csrPem, { subject: cn, sans }), keyPem };
    },
    signCsr,
    fingerprint: certificatePem => ca.fingerprint(certificatePem),
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}
