import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createBackupTransferRunner } from "@neotamia/ntacorn-backup/transfer";
import { createDockerfileBuilder } from "@neotamia/ntacorn-build-dockerfile";
import { createImageBuilder } from "@neotamia/ntacorn-build-image";
import type { Builder, RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import { createCaddyEdge, createCertificateProber } from "@neotamia/ntacorn-edge-caddy";
import { createCaddyLabelCheck } from "@neotamia/ntacorn-edge-caddy/labels-check";
import { createGitCliFetcher } from "@neotamia/ntacorn-git-cli";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { inspectCertificate, serveMtls, serverTlsOptions, type MtlsServer } from "@neotamia/ntacorn-transport-mtls";
import packageJson from "../package.json" with { type: "json" };
import { createAgentApp } from "./app";
import {
  createCertificateRenewal,
  createIdentityStore,
  ensureIdentity,
  recoverRenewal,
  type AgentIdentity,
} from "./certificates";
import type { AgentEnv } from "./env";
import { createEdgeCertificates } from "./edge-certificates";
import { createNodeHealthProbe } from "./health";
import { errorFields, log as defaultLog, type Logger } from "./logger";
import { createOperationManager } from "./operations";
import { createOperationRunner } from "./operations/runner";
import { createAgentLogs, type AgentLogsSettings } from "./logs";
import { createAgentSecrets } from "./secrets";
import { createAgentService } from "./service";
import { createDockerTerminals, createTerminalSessions } from "./terminal";

// Composition root of the agent (lot K), the agent's counterpart of apps/api/src/bootstrap.ts: the
// join on first start, then the Docker runtime with the server label (I25), the builders, the git
// fetcher and the Caddy edge, the operation manager, and the mTLS server of
// @neotamia/ntacorn-transport-mtls (serveMtls on node:https: Bun.serve does not expose the client
// certificate, so it could not check the control plane subject of I23).

export const AGENT_VERSION: string = packageJson.version;

export interface RunningAgent {
  readonly port: number;
  readonly serverId: string;
  readonly instanceId: string;
  stop(): Promise<void>;
}

export interface StartAgentOptions {
  log?: Logger | undefined;
  /** fetch of the join (tests). */
  fetch?: typeof fetch | undefined;
  /** Join attempts on network failures. */
  joinAttempts?: number | undefined;
  /** How long a finished operation stays readable. */
  operationRetentionMs?: number | undefined;
  /** Replaces the Docker runtime (tests). */
  runtime?: ((input: { instanceId: string; serverId: string }) => RuntimeAdapter) | undefined;
  /** Terminal sessions close after this long without input (M4-E). Default 15 min. */
  terminalIdleTimeoutMs?: number | undefined;
  /** M5 file logs, forwarders and edge statistics (lot AB). Default: retention defaults, no forwarder. */
  logs?: AgentLogsSettings | undefined;
}

export async function startAgent(env: AgentEnv, options: StartAgentOptions = {}): Promise<RunningAgent> {
  const log = options.log ?? defaultLog;
  await mkdir(env.stateDir, { recursive: true });
  const store = createIdentityStore(join(env.stateDir, "identity"));
  let identity: AgentIdentity = await recoverRenewal(
    store,
    await ensureIdentity({
      store,
      controlPlaneUrl: env.controlPlaneUrl,
      allowHttpControlPlane: env.allowHttpControlPlane,
      caFingerprint: env.caFingerprint,
      joinToken: env.joinToken,
      endpoint: env.endpoint,
      agentVersion: AGENT_VERSION,
      fetch: options.fetch,
      attempts: options.joinAttempts,
      log,
    })
  );
  const { serverId, instanceId } = identity.state;

  const edge = createCaddyEdge({ containerName: env.edgeContainer });
  const secrets = await createAgentSecrets(env.secretsDir, log);
  // M5-E (lot AB): what the runtime applies is captured into the node's file logs.
  const logs = createAgentLogs({
    stateDir: env.stateDir,
    runtime:
      options.runtime?.({ instanceId, serverId }) ??
      createDockerRuntime({
        socketPath: env.dockerSocket,
        edge,
        emitter: createComposeEmitter(),
        instanceId,
        serverId,
        stateDir: env.stateDir,
        secretFiles: secrets.files,
        redactor: secrets.redactor,
        // NTA-119: custom edge labels go through the edge's `caddy validate` before Compose.
        edgeLabelCheck: createCaddyLabelCheck({ socketPath: env.dockerSocket, edgeContainer: env.edgeContainer }),
      }),
    settings: options.logs,
    edgeContainer: env.edgeContainer,
    dockerSocket: env.dockerSocket,
    log,
  });
  const { runtime } = logs;
  const builders = new Map<string, Builder>([
    ["image", createImageBuilder()],
    ["dockerfile", createDockerfileBuilder({ stateDir: env.stateDir })],
  ]);
  const operations = createOperationManager({
    run: createOperationRunner({
      runtime,
      builders,
      fetcherFor: credential =>
        createGitCliFetcher({
          allowFileUrls: env.allowFileGitUrls,
          ...(credential === undefined ? {} : { resolveToken: async () => credential }),
        }),
      stateDir: env.stateDir,
      // M5 (lot AD): backups, restores and preview seeds run here, next to the data.
      transferBackup: createBackupTransferRunner(),
      serverId,
      buildLog: request => logs.buildSink(request),
    }),
    retentionMs: options.operationRetentionMs,
    log,
  });

  const tlsOf = (current: AgentIdentity) =>
    serverTlsOptions({
      certificatePem: current.certificatePem,
      keyPem: current.keyPem,
      caPem: current.caPem,
      allowedClientSubject: current.state.controlPlaneSubject,
    });
  let server: MtlsServer | undefined;
  const renewal = createCertificateRenewal({
    store,
    current: () => identity,
    onInstalled: next => {
      // Checked before the swap: a pair that does not match throws and the old identity stays.
      const tls = tlsOf(next);
      identity = next;
      server?.reload(tls);
    },
    log,
  });
  const service = createAgentService({
    serverId,
    instanceId,
    agentVersion: AGENT_VERSION,
    edgeContainer: env.edgeContainer,
    runtime,
    operations,
    prober: createCertificateProber({ host: env.edgeProbe.hostname, port: env.edgeProbe.port }),
    renewal,
    nodeHealth: createNodeHealthProbe({ socketPath: env.dockerSocket, edgeContainer: env.edgeContainer }),
    certificateExpiresAt: () => inspectCertificate(identity.certificatePem).notAfter.toISOString(),
    logs,
    edgeCertificates: createEdgeCertificates({ socketPath: env.dockerSocket, edgeContainer: env.edgeContainer, log }),
  });
  // M4-E: interactive `docker exec` in the containers of this server.
  const terminals = createTerminalSessions({
    open: createDockerTerminals({ socketPath: env.dockerSocket, instanceId, serverId }).open,
    instanceId,
    serverId,
    idleTimeoutMs: options.terminalIdleTimeoutMs,
    log,
  });
  const app = createAgentApp({ service, terminals });

  server = await serveMtls({
    tls: tlsOf(identity),
    hostname: env.listen.hostname,
    port: env.listen.port,
    // Only the control plane reaches this handler: serveMtls answers 403 to any other verified
    // client, and a client without a certificate of the instance CA fails the handshake.
    fetch: async request => {
      const started = performance.now();
      const route = new URL(request.url).pathname;
      try {
        const response = await app.handle(request);
        log("info", "agent.request", {
          method: request.method,
          route,
          status: response.status,
          durationMs: Math.round(performance.now() - started),
        });
        return response;
      } catch (error) {
        log("error", "agent.request_failed", { method: request.method, route, ...errorFields(error) });
        throw error;
      }
    },
  });
  const listening = server;
  log("info", "agent.listening", { host: env.listen.hostname, port: listening.port, serverId, instanceId });

  return {
    port: listening.port,
    serverId,
    instanceId,
    async stop() {
      operations.close();
      await terminals.closeAll();
      await listening.stop();
      await logs.close();
      log("info", "agent.stopped", { serverId });
    },
  };
}
