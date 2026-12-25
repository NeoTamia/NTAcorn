import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createDockerfileBuilder } from "@neotamia/ntacorn-build-dockerfile";
import { createImageBuilder } from "@neotamia/ntacorn-build-image";
import type { Builder, RuntimeAdapter } from "@neotamia/ntacorn-contracts";
import { createCaddyEdge, createCertificateProber } from "@neotamia/ntacorn-edge-caddy";
import { createGitCliFetcher } from "@neotamia/ntacorn-git-cli";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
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
import { createNodeHealthProbe } from "./health";
import { log as defaultLog, type Logger } from "./logger";
import { createOperationManager } from "./operations";
import { createOperationRunner } from "./operations/runner";
import { createAgentService } from "./service";
import { inspectCertificate, serverTlsOptions, startMtlsServer, type MtlsServer } from "./tls";

// Composition root of the agent (lot K), the agent's counterpart of apps/api/src/bootstrap.ts: the
// join on first start, then the Docker runtime with the server label (I25), the builders, the git
// fetcher and the Caddy edge, the operation manager, and the mTLS server.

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
  const runtime =
    options.runtime?.({ instanceId, serverId }) ??
    createDockerRuntime({
      socketPath: env.dockerSocket,
      edge,
      emitter: createComposeEmitter(),
      instanceId,
      serverId,
      stateDir: env.stateDir,
    });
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
    }),
    retentionMs: options.operationRetentionMs,
    log,
  });

  let server: MtlsServer | undefined;
  const renewal = createCertificateRenewal({
    store,
    current: () => identity,
    onInstalled: next => {
      identity = next;
      server?.setIdentity(next);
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
  });
  const app = createAgentApp({ service });

  server = await startMtlsServer({
    tls: serverTlsOptions({
      certificatePem: identity.certificatePem,
      keyPem: identity.keyPem,
      caPem: identity.caPem,
      allowedClientSubject: identity.state.controlPlaneSubject,
    }),
    listen: env.listen,
    handler: request => app.handle(request),
    log,
  });
  const listening = server;
  log("info", "agent.listening", { host: env.listen.hostname, port: listening.port, serverId, instanceId });

  return {
    port: listening.port,
    serverId,
    instanceId,
    async stop() {
      operations.close();
      await listening.stop();
      log("info", "agent.stopped", { serverId });
    },
  };
}
