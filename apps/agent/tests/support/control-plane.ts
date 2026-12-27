import {
  AGENT_CA_PATH,
  AGENT_JOIN_PATH,
  JoinRequestSchema,
  agentSubject,
  controlPlaneSubject,
  parseWith,
  type JoinRequest,
} from "@neotamia/ntacorn-contracts";
import { mtlsFetch } from "@neotamia/ntacorn-transport-mtls";
import type { Leaf, TestCa } from "./pki";

// Fake control plane for the join (spec M2 4.3): one valid one-time token, the CSR signed by the test
// CA with CN `agent:<slug>` and the endpoint host as SAN, and the client certificate of the control
// plane to call the agent with.

export interface FakeControlPlane {
  url: string;
  token: string;
  instanceId: string;
  serverId: string;
  /** Client certificate with CN control-plane:<instanceId> (I23). */
  client: Leaf;
  /** Join requests received, valid or not. */
  requests: JoinRequest[];
  /** Answers the next joins with this status (500 to test retries). */
  failWith: number | undefined;
  /** Requests to AGENT_CA_PATH (NTA-112). */
  caRequests: number;
  /** The CA certificate AGENT_CA_PATH and the join answer give; default the test CA's. */
  servedCaPem: { ca?: string | undefined; join?: string | undefined };
  stop(): Promise<void>;
}

export async function startFakeControlPlane(ca: TestCa, options: { slug?: string } = {}): Promise<FakeControlPlane> {
  const instanceId = Bun.randomUUIDv7();
  const serverId = Bun.randomUUIDv7();
  const token = `join-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const client = await ca.issue(controlPlaneSubject(instanceId), "client");
  let used = false;
  const plane: Omit<FakeControlPlane, "url" | "stop"> = {
    token,
    instanceId,
    serverId,
    client,
    requests: [],
    failWith: undefined,
    caRequests: 0,
    servedCaPem: {},
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === AGENT_CA_PATH && request.method === "GET") {
        plane.caRequests += 1;
        return Response.json({ caCertificatePem: plane.servedCaPem.ca ?? ca.caPem });
      }
      if (new URL(request.url).pathname !== AGENT_JOIN_PATH || request.method !== "POST")
        return new Response(null, { status: 404 });
      const parsed = parseWith(JoinRequestSchema, undefined, await request.json());
      if (!parsed.ok) return Response.json({ code: "VALIDATION_ERROR" }, { status: 422 });
      plane.requests.push(parsed.value);
      if (plane.failWith !== undefined) return Response.json({ code: "INTERNAL_ERROR" }, { status: plane.failWith });
      if (parsed.value.token !== token || used) return Response.json({ code: "JOIN_TOKEN_INVALID" }, { status: 401 });
      used = true;
      const host = new URL(parsed.value.endpoint).hostname.replace(/^\[(.*)\]$/, "$1");
      const certificatePem = await ca.signCsr(parsed.value.csrPem, {
        subject: agentSubject(options.slug ?? "node-2"),
        sans: [host],
      });
      return Response.json({
        serverId,
        instanceId,
        certificatePem,
        caCertificatePem: plane.servedCaPem.join ?? ca.caPem,
        controlPlaneSubject: controlPlaneSubject(instanceId),
      });
    },
  });
  return Object.assign(plane, {
    url: `http://127.0.0.1:${server.port}`,
    stop: async () => void (await server.stop(true)),
  }) as FakeControlPlane;
}

/**
 * The control plane's fetch: lot L's mtlsFetch with a client certificate, trusting only the test CA.
 * Without an identity, a plain fetch that presents no client certificate.
 */
export function clientFetch(identity: Leaf | undefined, caPem: string): typeof fetch {
  if (identity) return mtlsFetch({ ...identity, caPem });
  return ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, tls: { ca: caPem } })) as typeof fetch;
}
