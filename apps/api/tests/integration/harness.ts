import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import type { Builder, RemoveVolumesPolicy, RuntimeResourceRef } from "@neotamia/ntacorn-contracts";
import { createDeploymentPipeline, type ConfigEngine } from "@neotamia/ntacorn-core";
import {
  createDeploymentStore,
  createRepositories,
  createSecretCipher,
  parseSecretKey,
} from "@neotamia/ntacorn-database";
import { createTestDatabase } from "@neotamia/ntacorn-database/test-support";
import {
  createFakeAgent,
  createFakeAgentRegistry,
  createFakeBuilder,
  createFakeConfigEngine,
  createFakeFetcher,
  createFakeWorkspace,
} from "@neotamia/ntacorn-test-utils";
import { createApp } from "@/app";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { createControlPlane, createDeploymentContextPort } from "@/control-plane";
import { createRedisCancellationChannel } from "@/worker/cancellation";
import { createRedisDeploymentQueue } from "@/worker/redis-queue";
import { createDeploymentWorker } from "@/worker/worker";

export const TOKEN = "integration-token-".padEnd(48, "x");
/** Test-only key, never used outside these tests. */
export const SECRET_KEY = "11".repeat(32);

export function redisUrl(): string {
  const url = process.env.TEST_REDIS_URL;
  if (!url) throw new Error("TEST_REDIS_URL is required for the API integration tests");
  return url;
}

const quiet = () => undefined;
let counter = 0;
/** Unique slug per call, so tests share one database without resetting it. */
export const slug = (base: string) => `${base}-${(counter += 1)}-${Math.random().toString(36).slice(2, 6)}`;

export interface HarnessOptions {
  /** The dockerfile builder (git resources). Default: answers at once. */
  builder?: Builder | undefined;
  concurrency?: number | undefined;
  leaseMs?: number | undefined;
  /** Default: the fake configuration engine of test-utils. */
  config?: ConfigEngine | undefined;
}

/**
 * The API on PostgreSQL and Redis, with the real repositories, store, context port, queue, worker
 * and pipeline. Only the runtime side (agent, builders, fetcher, configuration engine unless given)
 * is faked.
 */
export async function createHarness(options: HarnessOptions = {}) {
  const database = await createTestDatabase();
  const repositories = createRepositories(database.db, { cipher: createSecretCipher(parseSecretKey(SECRET_KEY)) });
  const instance = await repositories.instance.ensure({ baseDomain: "ntacorn.localhost" });
  const store = createDeploymentStore(database.db);
  const context = createDeploymentContextPort(repositories);
  const prefix = `acorn-test-${crypto.randomUUID()}`;
  const queue = createRedisDeploymentQueue(redisUrl(), { prefix, pollMs: 50 });
  const cancellations = createRedisCancellationChannel(redisUrl(), { prefix });
  const removed: { ref: RuntimeResourceRef; volumes: RemoveVolumesPolicy }[] = [];
  const builder = options.builder ?? createFakeBuilder("dockerfile");
  // Like the LocalAgent, the fake agent builds with the dockerfile and image builders.
  const agent = createFakeAgent(undefined, { builders: { dockerfile: builder, image: createFakeBuilder("image") } });
  agent.remove = async (ref, removal) => {
    removed.push({ ref, volumes: removal.volumes });
  };
  const config = options.config ?? createFakeConfigEngine();
  const pipeline = createDeploymentPipeline({
    store,
    context,
    agents: createFakeAgentRegistry(agent),
    fetcher: createFakeFetcher(),
    workspace: createFakeWorkspace(),
    config,
    leaseMs: options.leaseMs,
  });
  const stateDir = mkdtempSync(join(tmpdir(), "acorn-api-"));
  const controlPlane = createControlPlane({
    repositories,
    store,
    context,
    agent,
    queue,
    cancellations,
    config,
    stateDir,
    log: quiet,
    deletionPollMs: 20,
  });
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator: createStaticTokenAuthenticator(TOKEN),
    controlPlane,
  });
  const worker = createDeploymentWorker({
    pipeline,
    store,
    queue,
    cancellations,
    concurrency: options.concurrency ?? 2,
    requeueDelayMs: 50,
    log: quiet,
  });

  /** Calls API v1 as the administrator. The body is what JSON.parse returns: tests assert it field by field. */
  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: ReturnType<typeof JSON.parse> }> {
    const response = await app.handle(
      new Request(`http://localhost/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  return {
    database,
    repositories,
    instance,
    store,
    context,
    pipeline,
    queue,
    cancellations,
    agent,
    removed,
    stateDir,
    controlPlane,
    worker,
    app,
    api,
    async close() {
      await worker.stop({ timeoutMs: 2_000 });
      await controlPlane.idle();
      const redis = new RedisClient(redisUrl());
      await redis.del(`${prefix}:deployments:ready`, `${prefix}:deployments:delayed`);
      redis.close();
      queue.close();
      cancellations.close();
      await database.client.end();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Polls until `check` holds. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await Bun.sleep(20);
  }
}

export const WHOAMI = {
  type: "application",
  source: { kind: "image", image: "traefik/whoami" },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
} as const;

export const GIT_APP = {
  type: "application",
  source: { kind: "git", repository: { url: "https://example.invalid/shop.git" }, build: { type: "dockerfile" } },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
} as const;

/** A project, its production environment and one resource, through the API. */
export async function seed(h: Harness, spec: object = WHOAMI) {
  const project = await h.api("POST", "/projects", { slug: slug("shop"), name: "Shop" });
  const environments = await h.api("GET", `/projects/${project.body.id}/environments`);
  const environment = environments.body.items[0];
  const resource = await h.api("POST", `/environments/${environment.id}/resources`, {
    slug: "web",
    name: "Web",
    spec,
  });
  if (resource.status !== 201) throw new Error(`Seeding failed: ${JSON.stringify(resource.body)}`);
  return { project: project.body, environment, resource: resource.body };
}
