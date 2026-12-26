import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteAgent } from "@neotamia/ntacorn-agent-client";
import {
  LABELS,
  LOCAL_SERVER_ID,
  TERMINAL_CLOSE_CODES,
  TERMINAL_WS_PATH,
  agentSubject,
  controlPlaneSubject,
  type AgentClient,
  type AgentRegistry,
  type Environment,
  type Principal,
  type Project,
  type Resource,
  type RuntimeAdapter,
  type TerminalServerMessage,
  type TerminalSession,
} from "@neotamia/ntacorn-contracts";
import {
  TEST_ADMIN_PRINCIPAL,
  TEST_PRINCIPALS,
  createFakeAuditLog,
  TEST_PROJECT_ID,
} from "@neotamia/ntacorn-test-utils";
import {
  createCsr,
  createOpensslCertificateAuthority,
  mtlsFetch,
  serveMtls,
  serverTlsOptions,
  type MtlsServer,
} from "@neotamia/ntacorn-transport-mtls";
import { createLocalAgent } from "@/agent/local";
import { createApp } from "@/app";
import { createAuditService } from "@/audit/service";
import { createAuthzService } from "@/authz/service";
import type { ControlPlane } from "@/control-plane";
import type { Lookups } from "@/control-plane/types";
import { createDockerTerminals as createLocalDockerTerminals, createTerminalService } from "@/terminal";
// The real agent of lot K and X, served over mutual TLS: the API package has no dependency on it,
// so its sources are imported directly, as the web's e2e fakes import the API's.
import { createAgentApp } from "../../../agent/src/app";
import { silentLog as silentAgentLog } from "../../../agent/src/logger";
import type { AgentService } from "../../../agent/src/service";
import { createDockerTerminals, createTerminalSessions } from "../../../agent/src/terminal";

// Browser terminal end to end (M4-E): a WebSocket client on the API's terminal routes, the
// RemoteAgent over mutual TLS (instance CA made by openssl), the agent's terminal sessions on
// 127.0.0.1:18662 (lot X's port), and a real `busybox` container labelled with a random instance
// id, removed in afterAll.

const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const AGENT_PORT = 18662;
/** The busybox image of the runtime probes, pinned by digest (runtime-docker `PROBE_IMAGE`). */
const BUSYBOX = "busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";
const TIMEOUT = 60_000;

const instanceId = Bun.randomUUIDv7();
const serverId = Bun.randomUUIDv7();
const now = new Date();
const project: Project = {
  id: TEST_PROJECT_ID,
  orgId: Bun.randomUUIDv7(),
  slug: "lotx",
  name: "Lot X",
  status: "active",
  networkScope: "environment",
  createdAt: now,
  updatedAt: now,
} as unknown as Project;
const environment = {
  id: Bun.randomUUIDv7(),
  projectId: project.id,
  slug: "production",
  name: "Production",
  kind: "permanent",
  status: "active",
  serverId,
  createdAt: now,
  updatedAt: now,
} as unknown as Environment;
const resource = {
  id: Bun.randomUUIDv7(),
  environmentId: environment.id,
  slug: "shell",
  name: "Shell",
  status: "running",
  createdAt: now,
  updatedAt: now,
} as unknown as Resource;

/** Only the lookups the terminal service uses. */
const find = {
  resource: async (resourceId: string) => {
    if (resourceId !== resource.id) throw new Error("unknown resource");
    return resource;
  },
  lineage: async () => ({ resource, environment, project }),
  runtimeRef: async () => ({
    instanceId,
    projectId: project.id,
    environmentId: environment.id,
    resourceId: resource.id,
    serverId,
  }),
} as unknown as Lookups;

const ADMIN_TOKEN = "terminal-integration-admin-token";
const VIEWER_TOKEN = "terminal-integration-viewer-token";
const principals = new Map<string, Principal>([
  [ADMIN_TOKEN, TEST_ADMIN_PRINCIPAL],
  [VIEWER_TOKEN, TEST_PRINCIPALS.viewer],
]);
const authenticator = {
  authenticate: async (request: Request) =>
    principals.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "") ?? null,
};

let root: string;
let agentServer: MtlsServer | undefined;
let remote: AgentClient;
let containerName: string;
const logLines: string[] = [];
const recordLog = (_level: string, event: string, fields: object = {}) =>
  void logLines.push(JSON.stringify({ event, ...fields }));

function docker$(...args: string[]): string {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.toString().slice(0, 300)}`);
  return result.stdout.toString().trim();
}

/** The API app with only its terminal service, on a free port: the routes of v1.ts as they are. */
async function startApi(options: { idleTimeoutMs?: number; agent?: AgentClient } = {}) {
  const agent = options.agent ?? remote;
  const agents: AgentRegistry = { forServer: () => agent, forEnvironment: async () => agent };
  // Lot V's guard and abilities, as in the API: the administrator may, the viewer may not (M4-E).
  const auditLog = createFakeAuditLog();
  const audit = createAuditService({ repositories: { auditEvents: auditLog }, log: () => undefined } as never);
  const authz = createAuthzService({
    repositories: {
      environments: { findById: async (id: string) => (id === environment.id ? environment : null) },
      resources: { findById: async (id: string) => (id === resource.id ? resource : null) },
    },
    store: {},
  } as never);
  const terminal = createTerminalService(
    {
      agents,
      log: recordLog,
      terminal: { idleTimeoutMs: options.idleTimeoutMs, authorizer: authz.authorizer, audit },
    },
    find
  );
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator,
    controlPlane: { terminal, authz, audit } as unknown as ControlPlane,
  });
  await new Promise<void>(resolve => app.listen({ hostname: "127.0.0.1", port: 0 }, () => resolve()));
  const port = app.server?.port;
  if (!port) throw new Error("The test API did not listen");
  return {
    app,
    audit: auditLog,
    origin: `http://127.0.0.1:${port}`,
    stop: async () => {
      await audit.idle();
      await app.stop();
    },
  };
}

async function createSession(origin: string, token = ADMIN_TOKEN, body: object = { cols: 80, rows: 24 }) {
  return fetch(`${origin}/api/v1/resources/${resource.id}/terminal`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A WebSocket client of the terminal: its output as text, its control frames, its close code. */
function connect(origin: string) {
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}${TERMINAL_WS_PATH}`);
  socket.binaryType = "arraybuffer";
  const decoder = new TextDecoder();
  const state = { output: "", messages: [] as TerminalServerMessage[], closeCode: undefined as number | undefined };
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const wake of waiters) wake();
  };
  socket.addEventListener("message", event => {
    if (typeof event.data === "string") state.messages.push(JSON.parse(event.data) as TerminalServerMessage);
    else state.output += decoder.decode(new Uint8Array(event.data as ArrayBuffer), { stream: true });
    notify();
  });
  socket.addEventListener("close", event => {
    state.closeCode = event.code;
    notify();
  });
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket error")), { once: true });
  });

  async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`Timed out waiting for ${what}; output: ${JSON.stringify(state.output.slice(-500))}`);
      // oxlint-disable-next-line no-await-in-loop -- waits for the next frame
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(left, 250));
        waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      waiters.clear();
    }
  }

  return {
    state,
    opened,
    send: (frame: object) => socket.send(JSON.stringify(frame)),
    until,
    close: () => socket.close(),
  };
}

async function openTerminal(origin: string, size = { cols: 80, rows: 24 }) {
  const response = await createSession(origin, ADMIN_TOKEN, size);
  expect(response.status).toBe(201);
  const session = (await response.json()) as TerminalSession;
  const client = connect(origin);
  await client.opened;
  client.send({ type: "open", token: session.token, ...size });
  await client.until(() => client.state.messages.some(message => message.type === "ready"), "ready");
  return { session, client };
}

describe.skipIf(!docker)("browser terminal over the agent (M4-E)", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "acorn-terminal-"));
    const ca = createOpensslCertificateAuthority({ dir: join(root, "ca") });
    const { caCertificatePem } = await ca.ensure();
    const { csrPem, keyPem } = await createCsr({ subject: agentSubject("lotx"), sans: ["localhost"] });
    const agentCertificatePem = await ca.signCsr(csrPem, {
      subject: agentSubject("lotx"),
      sans: ["localhost"],
      days: 1,
    });
    const controlPlane = await ca.issueClient(controlPlaneSubject(instanceId));

    // The real terminal sessions of the agent, on the local Docker engine.
    const terminals = createTerminalSessions({
      open: createDockerTerminals({ instanceId, serverId }).open,
      instanceId,
      serverId,
      log: silentAgentLog,
    });
    const app = createAgentApp({ service: {} as AgentService, terminals });
    agentServer = await serveMtls({
      tls: serverTlsOptions({
        certificatePem: agentCertificatePem,
        keyPem,
        caPem: caCertificatePem,
        allowedClientSubject: controlPlaneSubject(instanceId),
      }),
      hostname: "127.0.0.1",
      port: AGENT_PORT,
      fetch: request => app.handle(request),
    });
    remote = createRemoteAgent({
      endpoint: `https://localhost:${AGENT_PORT}`,
      fetch: mtlsFetch({
        ...controlPlane,
        caPem: caCertificatePem,
        pinnedFingerprint: ca.fingerprint(agentCertificatePem),
        expectedSubject: agentSubject("lotx"),
      }),
      serverId,
    });

    containerName = `ntacorn-lotx-terminal-${instanceId.slice(-12)}`;
    docker$(
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      `${LABELS.managed}=true`,
      "--label",
      `${LABELS.instance}=${instanceId}`,
      "--label",
      `${LABELS.server}=${serverId}`,
      "--label",
      `${LABELS.resource}=${resource.id}`,
      "--label",
      "com.docker.compose.service=shell",
      BUSYBOX,
      "sleep",
      "3600"
    );
  }, TIMEOUT);

  afterAll(async () => {
    // Only what this test created: the containers of its random instance id.
    const ids = docker$("ps", "-aq", "--filter", `label=${LABELS.instance}=${instanceId}`);
    if (ids) docker$("rm", "-f", ...ids.split("\n"));
    await agentServer?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  }, TIMEOUT);

  test(
    "opens a shell, echoes a command, resizes, and closes when the shell exits",
    async () => {
      const api = await startApi();
      try {
        const { session, client } = await openTerminal(api.origin);
        client.send({ type: "input", data: "echo lotx-$((6*7))\r" });
        await client.until(() => client.state.output.includes("lotx-42"), "the echo");

        client.send({ type: "resize", cols: 123, rows: 45 });
        client.send({ type: "input", data: "stty size\r" });
        await client.until(() => client.state.output.includes("45 123"), "the new size");

        client.send({ type: "input", data: "exit 3\r" });
        await client.until(() => client.state.closeCode !== undefined, "the close");
        expect(client.state.closeCode).toBe(TERMINAL_CLOSE_CODES.exited);
        expect(client.state.messages.at(-1)).toEqual({ type: "closed", reason: "exited", exitCode: 3 });

        // Audited, with no byte of the session.
        await Bun.sleep(50);
        expect(api.audit.events.map(event => event.action)).toEqual(["terminal.opened", "terminal.closed"]);
        // `terminal.opened` by the guard when the session was issued, `terminal.closed` by the terminal.
        expect(api.audit.events[0]).toMatchObject({
          actor: { subject: "admin", kind: "admin" },
          target: { type: "Resource", id: resource.id },
          outcome: "success",
        });
        expect(api.audit.events[1]).toMatchObject({
          target: { type: "Resource", id: resource.id },
          data: { sessionId: session.sessionId, reason: "exited", exitCode: 3 },
        });
        const logged = logLines.join("\n");
        expect(logged).toContain("terminal.opened");
        expect(logged).not.toContain("lotx-42");
        expect(logged).not.toContain("stty");
        expect(logged).not.toContain(session.token);
      } finally {
        await api.stop();
      }
    },
    TIMEOUT
  );

  test(
    "closes a session idle for too long",
    async () => {
      const api = await startApi({ idleTimeoutMs: 700 });
      try {
        const { client } = await openTerminal(api.origin);
        client.send({ type: "input", data: "echo still-here\r" });
        await client.until(() => client.state.output.includes("still-here"), "the echo");
        await client.until(() => client.state.closeCode !== undefined, "the idle close", 5000);
        expect(client.state.closeCode).toBe(TERMINAL_CLOSE_CODES.idle);
        expect(client.state.messages.at(-1)).toMatchObject({ type: "closed", reason: "idle" });
        await Bun.sleep(50);
        expect(api.audit.events.at(-1)).toMatchObject({ action: "terminal.closed", data: { reason: "idle" } });
      } finally {
        await api.stop();
      }
    },
    TIMEOUT
  );

  test(
    "refuses a principal without the terminal capability, and a reused or forged token",
    async () => {
      const api = await startApi();
      try {
        // The viewer of the project reads the resource but has no `terminal` (V's abilities).
        const denied = await createSession(api.origin, VIEWER_TOKEN);
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ code: "FORBIDDEN" });
        await Bun.sleep(50);
        expect(api.audit.events.at(-1)).toMatchObject({
          action: "authz.denied",
          outcome: "denied",
          data: { capability: "terminal" },
        });
        const anonymous = await createSession(api.origin, "nobody");
        expect(anonymous.status).toBe(401);

        // A token works once: the second connection is refused.
        const { session, client } = await openTerminal(api.origin);
        const replay = connect(api.origin);
        await replay.opened;
        replay.send({ type: "open", token: session.token, cols: 80, rows: 24 });
        await replay.until(() => replay.state.closeCode !== undefined, "the refusal");
        expect(replay.state.closeCode).toBe(TERMINAL_CLOSE_CODES.expired);
        expect(replay.state.messages.at(-1)).toMatchObject({ type: "closed", reason: "expired", code: "UNAUTHORIZED" });
        client.close();

        const forged = connect(api.origin);
        await forged.opened;
        forged.send({ type: "open", token: `${session.token.split(".")[0]}.${"A".repeat(43)}`, cols: 80, rows: 24 });
        await forged.until(() => forged.state.closeCode !== undefined, "the refusal");
        expect(forged.state.closeCode).toBe(TERMINAL_CLOSE_CODES.expired);
        expect(api.audit.events.filter(event => event.action === "terminal.opened")).toHaveLength(1);
        // Only the session that opened is recorded closed: the refused sockets opened nothing.
        await Bun.sleep(50);
        expect(api.audit.events.filter(event => event.action === "terminal.closed")).toHaveLength(1);
      } finally {
        await api.stop();
      }
    },
    TIMEOUT
  );

  test(
    "the local server goes through the LocalAgent",
    async () => {
      // A container of the local server: no server label, as M1 objects (isOnServer).
      docker$(
        "run",
        "-d",
        "--name",
        `${containerName}-local`,
        "--label",
        `${LABELS.managed}=true`,
        "--label",
        `${LABELS.instance}=${instanceId}`,
        "--label",
        `${LABELS.resource}=${resource.id}`,
        "--label",
        "com.docker.compose.service=local",
        BUSYBOX,
        "sleep",
        "3600"
      );
      const local = createLocalAgent({} as RuntimeAdapter, {
        openTerminal: createLocalDockerTerminals({ instanceId, serverId: LOCAL_SERVER_ID }).open,
      });
      const api = await startApi({ agent: local });
      try {
        const { client } = await openTerminal(api.origin);
        client.send({ type: "input", data: "echo local-$((40+2))\r" });
        await client.until(() => client.state.output.includes("local-42"), "the echo");
        client.send({ type: "input", data: "exit\r" });
        await client.until(() => client.state.closeCode !== undefined, "the close");
        expect(client.state.messages.at(-1)).toEqual({ type: "closed", reason: "exited", exitCode: 0 });
      } finally {
        await api.stop();
      }
    },
    TIMEOUT
  );

  test(
    "a resource without a running container answers RESOURCE_NOT_RUNNING",
    async () => {
      const api = await startApi();
      try {
        const response = await createSession(api.origin, ADMIN_TOKEN, { cols: 80, rows: 24, service: "missing" });
        expect(response.status).toBe(201);
        const session = (await response.json()) as TerminalSession;
        const client = connect(api.origin);
        await client.opened;
        client.send({ type: "open", token: session.token, cols: 80, rows: 24 });
        await client.until(() => client.state.closeCode !== undefined, "the close");
        expect(client.state.closeCode).toBe(TERMINAL_CLOSE_CODES.error);
        expect(client.state.messages.at(-1)).toMatchObject({ reason: "error", code: "RESOURCE_NOT_RUNNING" });
      } finally {
        await api.stop();
      }
    },
    TIMEOUT
  );
});
