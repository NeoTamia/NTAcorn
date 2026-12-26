import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { createSecureContext, createServer, type PeerCertificate, type Server } from "node:tls";
import { certificateStatusOf } from "@neotamia/ntacorn-contracts";
import { createCertificateProber } from "@/index";
import { formatIssuer, probeResultOf } from "@/probe";
import { createTestPki, opensslAvailable, type TestPki } from "../../pki";

// A TLS server standing in for the edge: it serves a certificate for the names it knows and aborts
// the handshake for the others, as Caddy does before it holds a certificate. Ephemeral ports, so
// that the unit tests of every package can run at the same time.

let EDGE_PORT = 0;
let SILENT_PORT = 0;
let CLOSED_PORT = 0;
const NOW = new Date("2026-12-25T12:00:00.000Z");

let pki: TestPki;
let edge: Server;
let silent: TcpServer;

async function listen(server: TcpServer): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  if (!opensslAvailable) return;
  pki = await createTestPki();
  const served = await pki.leaf("web.lotk.localhost", ["web.lotk.localhost", "*.apps.lotk.localhost"]);
  const other = await pki.leaf("other.lotk.localhost", ["other.lotk.localhost"]);
  const contexts = new Map([
    ["web.lotk.localhost", served],
    ["api.apps.lotk.localhost", served],
    // Answers with a certificate for another name, like a default certificate would.
    ["wrong.lotk.localhost", other],
  ]);
  edge = createServer({
    cert: served.certificatePem,
    key: served.keyPem,
    SNICallback: (name, callback) => {
      const identity = contexts.get(name);
      if (!identity) return callback(new Error("no certificate"));
      callback(null, createSecureContext({ cert: identity.certificatePem, key: identity.keyPem }));
    },
  });
  EDGE_PORT = await listen(edge);
  // Accepts TCP and never speaks TLS: the handshake budget runs out.
  silent = createTcpServer(() => undefined);
  SILENT_PORT = await listen(silent);
  // A port nobody listens on any more.
  const closed = createTcpServer();
  CLOSED_PORT = await listen(closed);
  await new Promise(resolve => closed.close(resolve));
});

afterAll(async () => {
  if (!opensslAvailable) return;
  edge.close();
  silent.close();
  await pki.dispose();
});

describe.skipIf(!opensslAvailable)("certificate prober", () => {
  test("reports the issuer and notAfter of the certificate served for each host, in order", async () => {
    const prober = createCertificateProber({ host: "127.0.0.1", port: EDGE_PORT, now: () => NOW });
    const results = await prober.probe(["web.lotk.localhost", "api.apps.lotk.localhost", "new.lotk.localhost"]);

    expect(results.map(result => [result.host, result.state])).toEqual([
      ["web.lotk.localhost", "active"],
      ["api.apps.lotk.localhost", "active"],
      ["new.lotk.localhost", "pending"],
    ]);
    const [web] = results;
    expect(web?.issuer).toBe("CN=Probe Test CA, O=NTAcorn tests");
    expect(web?.checkedAt).toBe(NOW.toISOString());
    const notAfter = Date.parse(web?.notAfter ?? "");
    expect(notAfter).toBeGreaterThan(Date.now());
    expect(notAfter).toBeLessThan(Date.now() + 2 * 86_400_000);
    expect(results[2]?.message).toBe("The edge serves no certificate for this host yet");
    if (web) expect(certificateStatusOf(web, new Date())).toBe("valid");
  });

  test("fails a certificate that does not cover the host", async () => {
    const prober = createCertificateProber({ host: "127.0.0.1", port: EDGE_PORT });
    const [wrong] = await prober.probe(["wrong.lotk.localhost"]);
    expect(wrong).toMatchObject({ state: "failed", message: "The served certificate does not cover this host" });
    expect(wrong?.issuer).toContain("Probe Test CA");
  });

  test("fails an unreachable or silent edge without throwing", async () => {
    const closed = createCertificateProber({ host: "127.0.0.1", port: CLOSED_PORT });
    expect(await closed.probe(["web.lotk.localhost"])).toMatchObject([
      { state: "failed", message: "The edge did not accept the TLS connection" },
    ]);
    const hanging = createCertificateProber({ host: "127.0.0.1", port: SILENT_PORT, timeoutMs: 200 });
    expect(await hanging.probe(["web.lotk.localhost"])).toMatchObject([
      { state: "failed", message: "The TLS handshake with the edge timed out" },
    ]);
  });

  test("probes many hosts with bounded concurrency", async () => {
    const prober = createCertificateProber({ host: "127.0.0.1", port: EDGE_PORT, concurrency: 2 });
    const hosts = Array.from({ length: 7 }, (_, index) =>
      index % 2 ? "web.lotk.localhost" : `n${index}.lotk.localhost`
    );
    const results = await prober.probe(hosts);
    expect(results.map(result => result.host)).toEqual(hosts);
    expect(results.map(result => result.state)).toEqual(
      hosts.map(host => (host.startsWith("web") ? "active" : "pending"))
    );
  });
});

describe("probe results", () => {
  test("an expired certificate stays active, and certificateStatusOf makes it expired", () => {
    const certificate = {
      issuer: { CN: "Caddy Local Authority - ECC Intermediate" },
      subject: { CN: "" },
      subjectaltname: "DNS:old.lotk.localhost",
      valid_from: "Jan  1 00:00:00 2025 GMT",
      valid_to: "Jan  2 00:00:00 2025 GMT",
      // Only the fields the probe reads: a full PeerCertificate needs a real handshake.
    } as unknown as PeerCertificate;
    const result = probeResultOf("old.lotk.localhost", { kind: "certificate", certificate }, NOW);
    expect(result).toEqual({
      host: "old.lotk.localhost",
      state: "active",
      issuer: "CN=Caddy Local Authority - ECC Intermediate",
      notAfter: "2025-01-02T00:00:00.000Z",
      checkedAt: NOW.toISOString(),
    });
    expect(certificateStatusOf(result, NOW)).toBe("expired");
  });

  test("formats issuers in a stable order", () => {
    expect(formatIssuer(undefined)).toBeUndefined();
    expect(formatIssuer({ O: "Let's Encrypt", C: "US", CN: "R11" } as never)).toBe("CN=R11, O=Let's Encrypt, C=US");
  });
});
