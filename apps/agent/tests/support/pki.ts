import { mkdtemp, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test instance CA on the openssl CLI, standing in for lot L's createOpensslCertificateAuthority
// until it merges: issues the control plane client certificate and signs agent CSRs. Keys are
// generated per run and removed with the directory. Swap for L's CA in a test once it exists.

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
  dispose(): Promise<void>;
}

async function openssl(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(["openssl", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`openssl ${args[0]} failed: ${stderr.trim()}`);
}

const sanList = (sans: string[]) => sans.map(entry => (isIP(entry) ? `IP:${entry}` : `DNS:${entry}`)).join(",");

export async function createTestCa(caName = "NTAcorn test CA"): Promise<TestCa> {
  const dir = await mkdtemp(join(tmpdir(), "acorn-agent-ca-"));
  await openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-days",
      "2",
      "-subj",
      `/CN=${caName}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ],
    dir
  );
  let serial = 0;

  async function sign(csrFile: string, subject: string, usage: "client" | "server", sans: string[], days: number) {
    const name = `cert-${++serial}`;
    const extensions = [
      "basicConstraints=CA:FALSE",
      `extendedKeyUsage=${usage === "client" ? "clientAuth" : "serverAuth"}`,
      ...(sans.length > 0 ? [`subjectAltName=${sanList(sans)}`] : []),
    ];
    await Bun.write(join(dir, `${name}.ext`), `${extensions.join("\n")}\n`);
    await openssl(
      [
        "x509",
        "-req",
        "-in",
        csrFile,
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        String(days),
        "-subj",
        `/CN=${subject}`,
        "-extfile",
        `${name}.ext`,
        "-out",
        `${name}.crt`,
      ],
      dir
    );
    return Bun.file(join(dir, `${name}.crt`)).text();
  }

  return {
    caPem: await Bun.file(join(dir, "ca.crt")).text(),
    async issue(cn, usage, sans = []) {
      const name = `leaf-${++serial}`;
      await openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`], dir);
      await openssl(["req", "-new", "-key", `${name}.key`, "-subj", `/CN=${cn}`, "-out", `${name}.csr`], dir);
      return {
        certificatePem: await sign(`${name}.csr`, cn, usage, sans, 1),
        keyPem: await Bun.file(join(dir, `${name}.key`)).text(),
      };
    },
    async signCsr(csrPem, options) {
      const file = `request-${++serial}.csr`;
      await Bun.write(join(dir, file), csrPem);
      return sign(file, options.subject, "server", options.sans, options.days ?? 1);
    },
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}
