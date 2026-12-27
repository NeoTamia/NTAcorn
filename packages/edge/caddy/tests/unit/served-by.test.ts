import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, manualCertificatePaths, validateCustomEdgeLabels } from "@neotamia/ntacorn-contracts";
import { createManualCertificateInstaller } from "@/certificates";

// Security review L13: which containers still serve a manual certificate. A fake Docker engine on a
// Unix socket lists the containers; nothing is written.

const ID = "0194f5a0-0000-7000-8000-0000000000aa";
const { certificate, key } = manualCertificatePaths(ID);
const managed = { [LABELS.managed]: "true" };

const containers = [
  // What labels.ts writes for a manual certificate: the site's `tls` key, on a managed container.
  { Names: ["/tenant-a"], Labels: { ...managed, caddy_1: "shop.test", "caddy_1.tls": `${certificate} ${key}` } },
  { Names: ["/tenant-b"], Labels: { ...managed, caddy: "b.test", "caddy.tls": `${certificate} ${key}` } },
  // Another tenant's custom header that names the path: the allowlist accepts it (below).
  { Names: ["/tenant-c"], Labels: { ...managed, caddy: "c.test", "caddy.header": `X-Cert ${certificate}` } },
  // A container NTAcorn does not manage, with a `tls` label.
  { Names: ["/foreign"], Labels: { caddy: "f.test", "caddy.tls": `${certificate} ${key}` } },
  // Another certificate whose path starts with this one's.
  { Names: ["/prefix"], Labels: { ...managed, caddy: "p.test", "caddy.tls": `${certificate}x ${key}x` } },
];

let dir: string;
let server: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "acorn-served-by-"));
  server = Bun.serve({
    unix: join(dir, "docker.sock"),
    fetch: request =>
      new URL(request.url).pathname === "/containers/json"
        ? Response.json(containers)
        : new Response("not found", { status: 404 }),
  });
});
afterAll(async () => {
  await server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

describe("servedBy (L13)", () => {
  test("the custom label allowlist lets a header value name a certificate path", () => {
    expect(validateCustomEdgeLabels({ "caddy.header": `X-Cert ${certificate}` })).toEqual([]);
  });

  test("only the tls keys of managed containers keep a certificate", async () => {
    const installer = createManualCertificateInstaller({
      socketPath: join(dir, "docker.sock"),
      edgeContainer: "acorn-caddy",
    });
    expect(await installer.servedBy(ID)).toEqual(["tenant-a", "tenant-b"]);
  });
});
