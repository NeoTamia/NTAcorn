import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test certificates made with the openssl CLI (no dependency): a CA and leaves signed by it. Every
// key is generated for the run and removed with the directory.

export const opensslAvailable =
  Bun.spawnSync(["openssl", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

export interface TestPki {
  dir: string;
  caPem: string;
  leaf(cn: string, sans: string[]): Promise<{ certificatePem: string; keyPem: string }>;
  dispose(): Promise<void>;
}

async function openssl(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(["openssl", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`openssl ${args[0]} failed: ${stderr.trim()}`);
}

export async function createTestPki(caName = "Probe Test CA"): Promise<TestPki> {
  const dir = await mkdtemp(join(tmpdir(), "acorn-probe-pki-"));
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
      `/O=NTAcorn tests/CN=${caName}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ],
    dir
  );
  let serial = 0;
  return {
    dir,
    caPem: await Bun.file(join(dir, "ca.crt")).text(),
    async leaf(cn, sans) {
      const name = `leaf-${++serial}`;
      await openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`], dir);
      await openssl(["req", "-new", "-key", `${name}.key`, "-subj", `/CN=${cn}`, "-out", `${name}.csr`], dir);
      const san = sans.map(entry => (/^[\d.]+$/.test(entry) ? `IP:${entry}` : `DNS:${entry}`)).join(",");
      await Bun.write(join(dir, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`);
      await openssl(
        [
          "x509",
          "-req",
          "-in",
          `${name}.csr`,
          "-CA",
          "ca.crt",
          "-CAkey",
          "ca.key",
          "-CAcreateserial",
          "-days",
          "1",
          "-extfile",
          `${name}.ext`,
          "-out",
          `${name}.crt`,
        ],
        dir
      );
      return {
        certificatePem: await Bun.file(join(dir, `${name}.crt`)).text(),
        keyPem: await Bun.file(join(dir, `${name}.key`)).text(),
      };
    },
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}
