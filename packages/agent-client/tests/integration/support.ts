import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_PATHS,
  AgentLogsQuerySchema,
  CertificateProbeRequestSchema,
  InstallCertificateBodySchema,
  OperationEventsQuerySchema,
  OperationParamsSchema,
  RemoveResourceBodySchema,
  RuntimeRefBodySchema,
  StartOperationBodySchema,
  agentSubject,
  controlPlaneSubject,
  validateStartOperation,
  type AgentLogsQuery,
  type DeploymentSpec,
  type OperationEvent,
  type RuntimeResourceRef,
  type StartOperationBody,
} from "@neotamia/ntacorn-contracts";
import {
  createCsr,
  createOpensslCertificateAuthority,
  mtlsFetch,
  serveMtls,
  serverTlsOptions,
  type MtlsFetch,
  type MtlsServer,
} from "@neotamia/ntacorn-transport-mtls";
import {
  TEST_ARTIFACT,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  testIds,
} from "@neotamia/ntacorn-test-utils";
import { Elysia, setupTypebox } from "elysia";

// A fake acorn-agent for the RemoteAgent tests: an Elysia app on the protocol schemas of
// contracts/agent.ts (not apps/agent, which lot K is writing), served over mutual TLS by
// transport-mtls with certificates of a test CA made by openssl in a temporary directory.

setupTypebox();

export const instanceId = "0194f5a0-0000-7000-8000-0000000000dd";
export const serverId = "0194f5a0-0000-7000-8000-0000000000ee";

/** CA, agent and control plane identities. `cleanup` removes the keys. */
export async function createTestPki() {
  const root = await mkdtemp(join(tmpdir(), "acorn-agent-client-"));
  const ca = createOpensslCertificateAuthority({ dir: join(root, "ca") });
  const { caCertificatePem } = await ca.ensure();
  const { csrPem, keyPem } = await createCsr({ subject: agentSubject("node-2"), sans: ["localhost"] });
  const agentCertificatePem = await ca.signCsr(csrPem, {
    subject: agentSubject("node-2"),
    sans: ["localhost"],
    days: 90,
  });
  const controlPlane = await ca.issueClient(controlPlaneSubject(instanceId));
  return {
    caCertificatePem,
    agent: { certificatePem: agentCertificatePem, keyPem },
    controlPlane,
    pinnedFingerprint: ca.fingerprint(agentCertificatePem),
    fetch(overrides: { pinnedFingerprint?: string } = {}): MtlsFetch {
      return mtlsFetch({
        ...controlPlane,
        caPem: caCertificatePem,
        pinnedFingerprint: overrides.pinnedFingerprint ?? ca.fingerprint(agentCertificatePem),
        expectedSubject: agentSubject("node-2"),
      });
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
export type TestPki = Awaited<ReturnType<typeof createTestPki>>;

export interface FakeOperation {
  id: string;
  body: StartOperationBody;
  journal: OperationEvent[];
  done: boolean;
  waiters: Set<() => void>;
}

type Entry = OperationEvent extends infer E ? (E extends OperationEvent ? Omit<E, "seq"> : never) : never;

const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: code.toLowerCase().replaceAll("_", "-"), code, title: code, status }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
const encoder = new TextEncoder();

/** The fake agent: its state survives stop() and start(), as a restarted process would not. */
export function createFakeAgent(pki: TestPki, port: number) {
  const operations = new Map<string, FakeOperation>();
  const byKey = new Map<string, string>();
  const calls = {
    starts: [] as StartOperationBody[],
    events: [] as { operationId: string; after: number | undefined }[],
    cancels: [] as string[],
    commands: [] as { path: string; body: unknown }[],
    logs: [] as AgentLogsQuery[],
  };
  const controls = {
    /** What a new operation does; by default nothing, the test pushes entries itself. */
    onStart: (_operation: FakeOperation) => undefined as void,
    /** The next event stream fails (connection cut) once it sent this many entries. */
    cutNextAfter: undefined as number | undefined,
    /** Event streams opened from now on send a `:` comment this often while idle. */
    keepAliveMs: undefined as number | undefined,
    /** Resource commands answer this problem instead of 202. */
    failCommands: undefined as { status: number; code: string } | undefined,
  };

  function push(operation: FakeOperation, entry: Entry): void {
    if (operation.done) return;
    operation.journal.push({ ...entry, seq: operation.journal.length + 1 } as OperationEvent);
    if (entry.type !== "event") operation.done = true;
    for (const wake of operation.waiters) wake();
    operation.waiters.clear();
  }

  function eventStream(operation: FakeOperation, after: number, signal: AbortSignal): Response {
    let sent = after;
    let count = 0;
    const cutAfter = controls.cutNextAfter;
    controls.cutNextAfter = undefined;
    const keepAliveMs = controls.keepAliveMs;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": connected\nretry: 20\n\n"));
      },
      async pull(controller) {
        for (;;) {
          if (signal.aborted) return controller.close();
          const next = operation.journal[sent];
          if (next) {
            if (cutAfter !== undefined && count >= cutAfter) {
              // Lets the entries already written reach the client, then drops the connection.
              // oxlint-disable-next-line no-await-in-loop -- leaves the loop right after
              await Bun.sleep(50);
              return controller.error(new Error("forced cut"));
            }
            sent += 1;
            count += 1;
            controller.enqueue(encoder.encode(`id: ${next.seq}\ndata: ${JSON.stringify(next)}\n\n`));
            if (next.type !== "event") controller.close();
            return;
          }
          // oxlint-disable-next-line no-await-in-loop -- waits for the next journal entry
          const woke = await new Promise<boolean>(resolve => {
            operation.waiters.add(() => resolve(true));
            signal.addEventListener("abort", () => resolve(true), { once: true });
            if (keepAliveMs !== undefined) setTimeout(() => resolve(false), keepAliveMs);
          });
          if (!woke) {
            controller.enqueue(encoder.encode(": keep-alive\n"));
            return;
          }
        }
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }

  const command = (path: string, body: unknown) => {
    calls.commands.push({ path, body });
    return controls.failCommands
      ? problem(controls.failCommands.status, controls.failCommands.code)
      : Response.json({ status: "accepted" }, { status: 202 });
  };

  const app = new Elysia()
    .get(AGENT_PATHS.health, () => ({ ok: true, runtime: "docker" as const, serverId, agentVersion: "0.0.0-test" }))
    .post(AGENT_PATHS.operations, { body: StartOperationBodySchema }, ({ body, status }) => {
      calls.starts.push(body);
      if (validateStartOperation(body).length > 0) return problem(422, "VALIDATION_ERROR");
      const existing = byKey.get(body.idempotencyKey);
      if (existing) return status(202, { operationId: existing });
      const operation: FakeOperation = { id: Bun.randomUUIDv7(), body, journal: [], done: false, waiters: new Set() };
      operations.set(operation.id, operation);
      byKey.set(body.idempotencyKey, operation.id);
      controls.onStart(operation);
      return status(202, { operationId: operation.id });
    })
    .get(
      AGENT_PATHS.operationEvents,
      { params: OperationParamsSchema, query: OperationEventsQuerySchema },
      ({ params, query, request }) => {
        calls.events.push({ operationId: params.operationId, after: query.after });
        const operation = operations.get(params.operationId);
        if (!operation) return problem(404, "OPERATION_NOT_FOUND");
        return eventStream(operation, query.after ?? 0, request.signal);
      }
    )
    .post(AGENT_PATHS.operationCancel, { params: OperationParamsSchema }, ({ params }) => {
      calls.cancels.push(params.operationId);
      const operation = operations.get(params.operationId);
      if (!operation) return problem(404, "OPERATION_NOT_FOUND");
      push(operation, { type: "error", error: { code: "CANCELLED", message: "Cancelled on request" } });
      return Response.json({ status: "accepted" }, { status: 202 });
    })
    .post(AGENT_PATHS.restart, { body: RuntimeRefBodySchema }, ({ body }) => command("restart", body))
    .post(AGENT_PATHS.stop, { body: RuntimeRefBodySchema }, ({ body }) => command("stop", body))
    .post(AGENT_PATHS.remove, { body: RemoveResourceBodySchema }, ({ body }) => command("remove", body))
    .post(AGENT_PATHS.status, { body: RuntimeRefBodySchema }, ({ body }) => {
      calls.commands.push({ path: "status", body });
      return {
        state: "running" as const,
        services: [{ service: "web", state: "running", health: "healthy" as const }],
      };
    })
    .get(AGENT_PATHS.logs, { query: AgentLogsQuerySchema }, ({ query }) => {
      calls.logs.push(query);
      const lines = ["one", "two", "three"].slice(-(query.tail ?? 3));
      const body = lines
        .map(
          line =>
            `data: ${JSON.stringify({ at: "2026-12-25T10:00:00.000Z", stream: "stdout", service: "web", line })}\n\n`
        )
        .join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    })
    .post(AGENT_PATHS.certificateProbe, { body: CertificateProbeRequestSchema }, ({ body }) => ({
      items: body.hosts.map(host => ({
        host,
        state: "active" as const,
        issuer: "Caddy Local Authority",
        checkedAt: "2026-12-25T10:00:00.000Z",
      })),
    }))
    .post(AGENT_PATHS.certificateCsr, () => ({
      csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nx\n-----END CERTIFICATE REQUEST-----\n",
    }))
    .put(AGENT_PATHS.certificate, { body: InstallCertificateBodySchema }, () => ({
      fingerprint: "a".repeat(64),
      notAfter: "2027-03-25T10:00:00.000Z",
    }));

  let server: MtlsServer | undefined;
  const tls = serverTlsOptions({
    ...pki.agent,
    caPem: pki.caCertificatePem,
    allowedClientSubject: controlPlaneSubject(instanceId),
  });

  return {
    operations,
    calls,
    controls,
    push,
    endpoint: `https://localhost:${port}`,
    /** The single operation started so far. */
    only(): FakeOperation {
      const [operation, ...others] = operations.values();
      if (!operation || others.length > 0) throw new Error(`expected one operation, got ${operations.size}`);
      return operation;
    },
    /** Resolves once the operation has `count` entries read by a client (or written, for 0). */
    async waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      // oxlint-disable-next-line no-await-in-loop -- polls a condition of the test
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("condition not met in time");
        // oxlint-disable-next-line no-await-in-loop -- polls a condition of the test
        await Bun.sleep(10);
      }
    },
    /** Forgets every operation, as an agent restarted without its journal. */
    forget(): void {
      operations.clear();
      byKey.clear();
    },
    async start(): Promise<void> {
      server = await serveMtls({ tls, port, hostname: "127.0.0.1", fetch: request => app.handle(request) });
    },
    async stop(): Promise<void> {
      await server?.stop();
      server = undefined;
      for (const operation of operations.values()) {
        for (const wake of operation.waiters) wake();
        operation.waiters.clear();
      }
    },
  };
}
export type FakeAgent = ReturnType<typeof createFakeAgent>;

/** A valid DeploymentSpec of the test utils (whoami). */
export function deploymentSpec(): DeploymentSpec {
  const ids = testIds();
  const context = makeContext({ ids });
  return makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: ids.instanceId,
    deploymentId: Bun.randomUUIDv7(),
    revision: 1,
    project: { id: ids.projectId, slug: context.project.slug },
    environment: { id: ids.environmentId, slug: context.environment.slug, kind: context.environment.kind },
    resource: { id: ids.resourceId, slug: context.resource.slug },
    artifact: TEST_ARTIFACT,
  });
}

export function refOf(spec: DeploymentSpec): RuntimeResourceRef {
  return {
    instanceId: spec.instanceId,
    projectId: spec.project.id,
    environmentId: spec.environment.id,
    resourceId: spec.resource.id,
  };
}

export const DEPLOY_RESULT = {
  networksCreated: ["acorn-net"],
  edgeAttached: [],
  containers: [{ service: "web", containerId: "c0ffee" }],
  healthy: true,
  services: [{ service: "web", healthy: true }],
};
