import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createRemoteAgent } from "@neotamia/ntacorn-agent-client";
import {
  AGENT_PATHS,
  CertificateProbeRequestSchema,
  InstallCertificateBodySchema,
  OperationEventsQuerySchema,
  OperationParamsSchema,
  StartOperationBodySchema,
  agentSubject,
  type OperationEvent,
  type StartOperationBody,
} from "@neotamia/ntacorn-contracts";
import { serverJoinTokens, servers } from "@neotamia/ntacorn-database";
import { emptyReconcileReport } from "@neotamia/ntacorn-test-utils";
import {
  createCsr,
  createOpensslCertificateAuthority,
  inspectCertificate,
  mtlsFetch,
  serveMtls,
  serverTlsOptions,
  type MtlsServer,
} from "@neotamia/ntacorn-transport-mtls";
import { eq, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { createApp } from "@/app";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { createControlPlaneIdentity, createRemoteAgentFactory } from "@/agent/remote";
import { WHOAMI, createHarness, seed, slug, until, type Harness } from "./harness";

// End to end over mutual TLS (spec M2 4.3, I22, I23): the real instance CA (openssl), the real
// RemoteAgent and mTLS fetch of lot L, against a fake agent served with lot L's `serveMtls` on
// 127.0.0.1:18541 (lot M's ports). The agent joins with a real CSR, the control plane pins its
// certificate, drives it (health, reconcile, build, deploy, probes) and renews its certificate.

const PORT = 18541;
const ENDPOINT = `https://localhost:${PORT}`;

let h: Harness;
let root: string;

/** A fake agent: the agent's identity comes from its join, like apps/agent. */
function createFakeAgent() {
  const operations = new Map<string, { body: StartOperationBody; result: unknown }>();
  const started: StartOperationBody[] = [];
  const state = {
    serverId: "",
    keyPem: "",
    certificatePem: "",
    caPem: "",
    allowedClientSubject: "",
    pendingKeyPem: "",
  };
  let server: MtlsServer | undefined;

  const resultOf = (body: StartOperationBody): unknown => {
    if (body.kind === "reconcile") return emptyReconcileReport();
    if (body.kind === "build") return { imageRef: "traefik/whoami" };
    return { networksCreated: [], edgeAttached: [], containers: [], healthy: true, services: [] };
  };

  const app = new Elysia()
    .get(AGENT_PATHS.health, () => ({
      ok: true,
      runtime: "docker" as const,
      serverId: state.serverId,
      agentVersion: "0.1.0-mtls",
      certificateExpiresAt: inspectCertificate(state.certificatePem).notAfter.toISOString(),
    }))
    .post(AGENT_PATHS.operations, { body: StartOperationBodySchema }, ({ body, status }) => {
      started.push(body);
      const id = Bun.randomUUIDv7();
      operations.set(id, { body, result: resultOf(body) });
      return status(202, { operationId: id });
    })
    .get(
      AGENT_PATHS.operationEvents,
      { params: OperationParamsSchema, query: OperationEventsQuerySchema },
      ({ params }) => {
        const operation = operations.get(params.operationId);
        if (!operation) return new Response(null, { status: 404 });
        const entry = { seq: 1, type: "result", result: operation.result } as OperationEvent;
        return new Response(`id: 1\ndata: ${JSON.stringify(entry)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
    )
    .post(AGENT_PATHS.certificateProbe, { body: CertificateProbeRequestSchema }, ({ body }) => ({
      items: body.hosts.map(host => ({
        host,
        state: "active" as const,
        issuer: "Caddy Local Authority",
        notAfter: "2027-06-01T00:00:00.000Z",
        checkedAt: new Date().toISOString(),
      })),
    }))
    .post(AGENT_PATHS.certificateCsr, async () => {
      const { csrPem, keyPem } = await createCsr({ subject: agentSubject("node-mtls"), sans: ["localhost"] });
      state.pendingKeyPem = keyPem;
      return { csrPem };
    })
    .put(AGENT_PATHS.certificate, { body: InstallCertificateBodySchema }, ({ body }) => {
      state.certificatePem = body.certificatePem;
      state.keyPem = state.pendingKeyPem;
      server?.reload(tls());
      const info = inspectCertificate(body.certificatePem);
      return { fingerprint: info.fingerprint, notAfter: info.notAfter.toISOString() };
    });

  const tls = () =>
    serverTlsOptions({
      certificatePem: state.certificatePem,
      keyPem: state.keyPem,
      caPem: state.caPem,
      allowedClientSubject: state.allowedClientSubject,
    });

  return {
    state,
    started,
    async start() {
      server = await serveMtls({
        tls: tls(),
        port: PORT,
        hostname: "127.0.0.1",
        fetch: request => app.handle(request),
      });
    },
    async stop() {
      await server?.stop();
      server = undefined;
    },
  };
}

const agent = createFakeAgent();

beforeAll(async () => {
  root = await mkdtemp(joinPath(tmpdir(), "acorn-api-mtls-"));
  const ca = createOpensslCertificateAuthority({ dir: joinPath(root, "ca") });
  h = await createHarness({
    certificateAuthority: ca,
    createRemote: ({ instanceId }) =>
      createRemoteAgentFactory({
        identity: createControlPlaneIdentity({ ca, instanceId }),
        reattachTimeoutMs: 2_000,
        mtlsFetch,
        createRemoteAgent,
      }),
  });
  await h.worker.start();
});
afterAll(async () => {
  await agent.stop();
  await h.close();
  await rm(root, { recursive: true, force: true });
});

async function join(body: object) {
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator: createStaticTokenAuthenticator(undefined),
    controlPlane: h.controlPlane,
  });
  const response = await app.handle(
    new Request("http://localhost/api/v1/agents/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
}

describe("a remote server over mutual TLS", () => {
  test("joins, goes online, deploys, reports certificates and renews its own", async () => {
    const created = await h.api("POST", "/servers", { slug: "node-mtls", name: "Node mTLS" });
    expect(created.status).toBe(201);
    const serverId = created.body.server.id as string;

    // The agent's first start: a fresh key, a CSR, the join, then mTLS with what it got.
    const { csrPem, keyPem } = await createCsr({ subject: agentSubject("node-mtls"), sans: ["localhost"] });
    const joined = await join({ token: created.body.joinToken, csrPem, endpoint: ENDPOINT, agentVersion: "0.1.0" });
    expect(joined.status).toBe(200);
    const issued = inspectCertificate(joined.body.certificatePem);
    expect(issued).toMatchObject({ subject: agentSubject("node-mtls"), sans: ["localhost"] });
    Object.assign(agent.state, {
      serverId,
      keyPem,
      certificatePem: joined.body.certificatePem,
      caPem: joined.body.caCertificatePem,
      allowedClientSubject: joined.body.controlPlaneSubject,
    });
    await agent.start();
    expect(
      await join({ token: created.body.joinToken, csrPem, endpoint: ENDPOINT, agentVersion: "0.1.0" })
    ).toMatchObject({ status: 401, body: { code: "JOIN_TOKEN_INVALID" } });

    // The heartbeat reaches the agent through the pinned mTLS fetch and turns the server online.
    await until(async () => (await h.api("GET", `/servers/${serverId}`)).body.status === "online", 15_000);
    await h.supervisor.idle();
    const online = (await h.api("GET", `/servers/${serverId}`)).body;
    expect(online).toMatchObject({ certificateFingerprint: issued.fingerprint, agentVersion: "0.1.0-mtls" });
    expect(new Date(online.certificateExpiresAt).getTime()).toBe(issued.notAfter.getTime());
    expect(agent.started.filter(body => body.kind === "reconcile").at(-1)?.reconcile?.desired).toMatchObject({
      serverId,
      partial: true,
    });

    // A deployment to an environment of this server runs on the agent, never locally.
    const { project } = await seed(h);
    const environment = await h.api("POST", `/projects/${project.id}/environments`, {
      slug: "staging",
      name: "Staging",
      serverId,
    });
    const resource = await h.api("POST", `/environments/${environment.body.id}/resources`, {
      slug: slug("web"),
      name: "Web",
      spec: WHOAMI,
    });
    const queued = await h.api("POST", `/resources/${resource.body.id}/deployments`, { trigger: "cli" });
    await until(async () => (await h.api("GET", `/deployments/${queued.body.id}`)).body.status === "active", 15_000);
    expect(agent.started.find(body => body.kind === "deploy")).toMatchObject({
      idempotencyKey: `${queued.body.id}:deploy`,
    });
    expect(h.agent.deployed.some(spec => spec.resource.id === resource.body.id)).toBe(false);

    // Certificate probes are stored on the domain.
    const current = await h.repositories.servers.get(serverId);
    if (!current) throw new Error("The server is missing");
    await h.supervisor.certificates.pollServer(current);
    const domains = await h.api("GET", `/resources/${resource.body.id}/domains`);
    expect(domains.body.items[0].certificate).toMatchObject({ status: "valid", issuer: "Caddy Local Authority" });

    // Renewal: CSR, signature by the CA, installation, new pin; the agent keeps answering.
    await h.database.db
      .update(servers)
      .set({ certificateExpiresAt: sql`now() + interval '10 days'` })
      .where(eq(servers.id, serverId));
    expect((await h.supervisor.renewal.renewDue()).map(server => server.id)).toEqual([serverId]);
    const renewed = (await h.api("GET", `/servers/${serverId}`)).body;
    expect(renewed.certificateFingerprint).toBe(inspectCertificate(agent.state.certificatePem).fingerprint);
    expect(renewed.certificateFingerprint).not.toBe(issued.fingerprint);
    expect((await h.supervisor.heartbeat.check(serverId))?.status).toBe("online");
    expect(
      await h.database.db.select().from(serverJoinTokens).where(eq(serverJoinTokens.serverId, serverId))
    ).toHaveLength(1);
  }, 60_000);
});
