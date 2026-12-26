import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSubject, controlPlaneSubject } from "@neotamia/ntacorn-contracts";
import {
  createCsr,
  createOpensslCertificateAuthority,
  mtlsFetch,
  serveMtls,
  serverTlsOptions,
  type MtlsServer,
} from "@/index";

// A test mTLS server on 127.0.0.1:18530 (ports 18530 to 18539 are lot L's), with a CA, agent and
// control plane certificates made by openssl in a temporary directory removed at the end.

const PORT = 18530;
const instanceId = "0194f5a0-0000-7000-8000-0000000000bb";
const root = await mkdtemp(join(tmpdir(), "acorn-mtls-"));
const ca = createOpensslCertificateAuthority({ dir: join(root, "ca") });
const otherCa = createOpensslCertificateAuthority({ dir: join(root, "other-ca"), commonName: "Other CA" });
const { caCertificatePem } = await ca.ensure();

async function agentIdentity(sans: string[]) {
  const { csrPem, keyPem } = await createCsr({ subject: agentSubject("node-2"), sans });
  const certificatePem = await ca.signCsr(csrPem, { subject: agentSubject("node-2"), sans, days: 90 });
  return { certificatePem, keyPem };
}

const agent = await agentIdentity(["localhost", "127.0.0.1"]);
const controlPlane = await ca.issueClient(controlPlaneSubject(instanceId));
const strangerClient = await ca.issueClient(controlPlaneSubject("0194f5a0-0000-7000-8000-0000000000cc"));
const foreignClient = await otherCa.issueClient(controlPlaneSubject(instanceId));
const pinned = ca.fingerprint(agent.certificatePem);

const tls = (identity: { certificatePem: string; keyPem: string }) =>
  serverTlsOptions({ ...identity, caPem: caCertificatePem, allowedClientSubject: controlPlaneSubject(instanceId) });
const clientFetch = (overrides: Partial<Parameters<typeof mtlsFetch>[0]> = {}) =>
  mtlsFetch({
    certificatePem: controlPlane.certificatePem,
    keyPem: controlPlane.keyPem,
    caPem: caCertificatePem,
    pinnedFingerprint: pinned,
    expectedSubject: agentSubject("node-2"),
    ...overrides,
  });
const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => error as { code?: string; name?: string }
  );

let server: MtlsServer;
let lastAbort: AbortSignal | undefined;
// A plain HTTP server an agent could redirect the control plane to (SSRF, finding M4).
const sinkRequests: string[] = [];
const sink = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: request => {
    sinkRequests.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({ reached: true });
  },
});
const sinkUrl = `http://127.0.0.1:${sink.port}`;
const url = `https://localhost:${PORT}`;

beforeAll(async () => {
  server = await serveMtls({
    tls: tls(agent),
    port: PORT,
    fetch: async request => {
      lastAbort = request.signal;
      const path = new URL(request.url).pathname;
      if (path === "/stream") {
        let step = 0;
        return new Response(
          new ReadableStream({
            async pull(controller) {
              step += 1;
              if (step > 3) return controller.close();
              await Bun.sleep(step === 1 ? 0 : 50);
              controller.enqueue(new TextEncoder().encode(`chunk ${step}\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      }
      if (path === "/hang") return new Response(new ReadableStream({ pull: () => new Promise(() => undefined) }));
      if (path === "/redirect") return new Response(null, { status: 307, headers: { location: `${sinkUrl}/sink` } });
      const body = request.method === "POST" ? await request.text() : "";
      return Response.json({ path, method: request.method, body });
    },
  });
});
afterAll(async () => {
  await sink.stop(true);
  await server.stop();
  await rm(root, { recursive: true, force: true });
});

describe("mutual TLS between the control plane and an agent", () => {
  test("accepts the control plane certificate on a pinned agent", async () => {
    const fetcher = clientFetch();
    for (let i = 0; i < 3; i++) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, over the kept-alive connection
      const response = await fetcher(`${url}/v1/health`);
      expect(response.status).toBe(200);
      // oxlint-disable-next-line no-await-in-loop -- read before the next request
      expect(await response.json()).toEqual({ path: "/v1/health", method: "GET", body: "" });
    }
    const posted = await fetcher(`${url}/v1/operations`, { method: "POST", body: '{"a":1}' });
    expect(await posted.json()).toMatchObject({ method: "POST", body: '{"a":1}' });
    fetcher.close();
  });

  test("refuses a client without a certificate", async () => {
    const error = await errorOf(fetch(`${url}/v1/health`, { tls: { ca: caCertificatePem } }));
    expect(error).not.toBe("resolved");
  });

  test("refuses a client certificate of another CA", async () => {
    const error = await errorOf(clientFetch({ ...foreignClient })(`${url}/v1/health`));
    expect(error).not.toBe("resolved");
  });

  test("refuses a client certificate of the CA with another subject (403)", async () => {
    const response = await clientFetch({ ...strangerClient })(`${url}/v1/health`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
  });

  test("refuses an agent certificate presented as a client (serverAuth only)", async () => {
    const error = await errorOf(clientFetch({ ...agent })(`${url}/v1/health`));
    expect(error).not.toBe("resolved");
  });

  test("rejects an agent whose certificate is not the pinned one", async () => {
    const error = await errorOf(clientFetch({ pinnedFingerprint: "0".repeat(64) })(`${url}/v1/health`));
    expect(error).toMatchObject({
      code: "AGENT_REJECTED",
      message: "The agent certificate does not match the pinned fingerprint",
    });
  });

  test("rejects an agent with an unexpected subject", async () => {
    const error = await errorOf(clientFetch({ expectedSubject: agentSubject("node-3") })(`${url}/v1/health`));
    expect(error).toMatchObject({ code: "AGENT_REJECTED" });
  });

  test("rejects a server certificate of another CA", async () => {
    const otherCaPem = (await otherCa.ensure()).caCertificatePem;
    const error = await errorOf(clientFetch({ caPem: otherCaPem, pinnedFingerprint: undefined })(`${url}/v1/health`));
    expect(error).toMatchObject({ code: "AGENT_REJECTED" });
  });

  test("rejects an agent certificate that does not name the endpoint host", async () => {
    const error = await errorOf(clientFetch({ pinnedFingerprint: undefined })(`https://127.0.0.2:${PORT}`));
    // 127.0.0.2 is not listened on: the call fails, whatever the reason; the host check is below.
    expect(error).not.toBe("resolved");
    const elsewhere = await agentIdentity(["other.example.test"]);
    const other = await serveMtls({ tls: tls(elsewhere), port: PORT + 1, fetch: () => new Response("ok") });
    try {
      const rejected = await errorOf(clientFetch({ pinnedFingerprint: undefined })(`https://localhost:${PORT + 1}`));
      expect(rejected).toMatchObject({ code: "AGENT_REJECTED" });
    } finally {
      await other.stop();
    }
  });

  test("ignores a per-request tls option that would weaken the verification", async () => {
    const fetcher = clientFetch({ pinnedFingerprint: "0".repeat(64) });
    const init = { tls: { rejectUnauthorized: false, checkServerIdentity: () => undefined } };
    expect(await errorOf(fetcher(`${url}/v1/health`, init))).toMatchObject({ code: "AGENT_REJECTED" });
  });

  test("never follows a redirect of the agent, whatever the request asks", async () => {
    const fetcher = clientFetch();
    const responses = await Promise.all(
      ([undefined, "follow"] as const).map(redirect =>
        fetcher(`${url}/redirect`, { method: "POST", body: "secret", redirect })
      )
    );
    expect(responses.map(response => response.status)).toEqual([307, 307]);
    expect(sinkRequests).toEqual([]);
    fetcher.close();
  });

  test("streams responses chunk by chunk and aborts the handler when the client leaves", async () => {
    const fetcher = clientFetch();
    const response = await fetcher(`${url}/stream`);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("chunk 1\n");
    const rest = async (): Promise<string> => {
      const { done, value } = await reader.read();
      return done ? "" : new TextDecoder().decode(value) + (await rest());
    };
    expect(await rest()).toBe("chunk 2\nchunk 3\n");

    const controller = new AbortController();
    const hanging = await fetcher(`${url}/hang`, { signal: controller.signal });
    expect(hanging.status).toBe(200);
    controller.abort();
    await Bun.sleep(100);
    expect(lastAbort?.aborted).toBe(true);
    fetcher.close();
  });

  test("swaps the agent identity on reload (certificate renewal)", async () => {
    const renewed = await agentIdentity(["localhost"]);
    server.reload(tls(renewed));
    try {
      const response = await clientFetch({ pinnedFingerprint: ca.fingerprint(renewed.certificatePem) })(`${url}/x`);
      expect(response.status).toBe(200);
      expect(await errorOf(clientFetch()(`${url}/x`))).toMatchObject({ code: "AGENT_REJECTED" });
    } finally {
      server.reload(tls(agent));
    }
  });
});
