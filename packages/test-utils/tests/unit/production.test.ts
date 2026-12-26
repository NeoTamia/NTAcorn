import { afterEach, describe, expect, test } from "bun:test";
import { AcornError } from "@neotamia/ntacorn-contracts";
import {
  createFakeNotifier,
  createFakePreviewSeeder,
  createFakeSecretProvider,
  createFakeSecretProviderRegistry,
  createMemoryBackupDestination,
  createMemoryLogStore,
  createMemorySecretStore,
  fakeSecretFingerprint,
  makeContext,
  makeDeploymentSpec,
  makeEffectiveConfig,
  TEST_ARTIFACT,
} from "@/index";
import {
  createFakeApprise,
  createFakeDoppler,
  createFakeInfisical,
  createFakeLoki,
  createFakeOtlp,
  createFakePushover,
  type FakeHttpService,
} from "@/services/index";

const ctx = { environmentId: "env" };
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof AcornError ? error.code : String(error))
  );

describe("fake secret providers", () => {
  test("resolve by key with a version, rotate, and pin an older version", async () => {
    const vault = createFakeSecretProvider("vault", { "shop/db": "first" });
    expect(await vault.resolve([{ provider: "v", key: "shop/db" }], ctx)).toEqual([
      { ref: { provider: "v", key: "shop/db" }, value: "first", version: "1" },
    ]);
    vault.rotate("shop/db", "second");
    expect((await vault.resolve([{ provider: "v", key: "shop/db" }], ctx))[0]?.value).toBe("second");
    expect((await vault.resolve([{ provider: "v", key: "shop/db", version: "1" }], ctx))[0]?.value).toBe("first");
    expect(vault.calls).toEqual([["shop/db"], ["shop/db"], ["shop/db"]]);
  });

  test("missing secrets and a provider down have their codes", async () => {
    const doppler = createFakeSecretProvider("doppler");
    expect(await codeOf(doppler.resolve([{ provider: "d", key: "nope" }], ctx))).toBe("SECRET_NOT_FOUND");
    doppler.unavailable = true;
    expect(await codeOf(doppler.resolve([{ provider: "d", key: "nope" }], ctx))).toBe("SECRET_PROVIDER_UNAVAILABLE");
    expect((await doppler.test()).ok).toBe(false);
    const registry = createFakeSecretProviderRegistry({ d: doppler });
    expect(await registry.forRef({ provider: "d", key: "x" }, ctx)).toBe(doppler);
    expect(await codeOf(registry.forRef({ provider: "other", key: "x" }, ctx))).toBe("SECRET_PROVIDER_UNAVAILABLE");
  });

  test("snapshots are written once and fall back to an HMAC fingerprint", async () => {
    const store = createMemorySecretStore();
    const versions = await store.write("d1", [
      { key: "A", ref: { provider: "p", key: "a" }, value: "secret-a", version: "7" },
      { key: "B", ref: { provider: "p", key: "b" }, value: "secret-b" },
    ]);
    expect(versions.map(entry => entry.version)).toEqual(["7", fakeSecretFingerprint("secret-b")]);
    expect(JSON.stringify(versions)).not.toContain("secret-b");
    expect((await store.read("d1"))?.[1]?.value).toBe("secret-b");
    expect(await store.read("d2")).toBeNull();
    expect(await codeOf(store.write("d1", []))).toBe("DEPLOYMENT_STATE_CONFLICT");
  });
});

describe("other in-memory fakes", () => {
  test("a notifier records what it sends and fails on demand", async () => {
    const notifier = createFakeNotifier("pushover");
    const message = {
      event: "deployment.failed" as const,
      title: "t",
      body: "b",
      severity: "failure" as const,
      dedupKey: "k",
      at: new Date().toISOString(),
    };
    notifier.failNext();
    expect(await codeOf(notifier.send(message))).toBe("NOTIFICATION_FAILED");
    await notifier.send(message);
    expect(notifier.sent).toHaveLength(1);
  });

  test("the log store reads ranges and prunes all but the latest revisions", async () => {
    const store = createMemoryLogStore();
    const target = (revision: number) => ({
      projectId: "p",
      environmentId: "e",
      resourceId: "r",
      deploymentId: `d${revision}`,
      revision,
    });
    for (const revision of [1, 2, 3]) {
      const lines = ["a", "b", "c"].map(line => ({ at: new Date().toISOString(), stream: "stdout" as const, line }));
      await store.append(target(revision), lines);
    }
    const read = async (range: object) => (await Array.fromAsync(store.read("d3", "stdout", range))).map(l => l.line);
    expect(await read({ offset: 1, limit: 1 })).toEqual(["b"]);
    expect(await read({ tail: 2 })).toEqual(["b", "c"]);
    expect(await store.prune("r", 2)).toEqual(["d1"]);
    expect([...store.files.keys()]).toEqual(["d2", "d3"]);
  });

  test("a backup destination stores, lists and deletes objects", async () => {
    const destination = createMemoryBackupDestination();
    const stream = async function* () {
      yield new TextEncoder().encode("ab");
      yield new TextEncoder().encode("c");
    };
    expect(await destination.put("r/p/1.tar", stream())).toEqual({ sizeBytes: 3 });
    expect((await destination.list("r/")).map(entry => entry.key)).toEqual(["r/p/1.tar"]);
    const bytes = Buffer.concat(await Array.fromAsync(destination.get("r/p/1.tar")));
    expect(bytes.toString()).toBe("abc");
    await destination.delete("r/p/1.tar");
    expect(await codeOf(Array.fromAsync(destination.get("r/p/1.tar")))).toBe("NOT_FOUND");
  });

  test("the preview seeder seeds an environment once", async () => {
    const seeder = createFakePreviewSeeder();
    const context = makeContext();
    const spec = makeDeploymentSpec({
      config: makeEffectiveConfig(context),
      instanceId: context.instance.instanceId,
      deploymentId: crypto.randomUUID(),
      revision: 1,
      project: { id: context.project.id, slug: context.project.slug },
      environment: { id: context.environment.id, slug: context.environment.slug, kind: "preview" },
      resource: { id: context.resource.id, slug: context.resource.slug },
      artifact: TEST_ARTIFACT,
    });
    const run = { signal: new AbortController().signal, log: { write() {} } };
    expect(await seeder.ensureSeeded({ deploymentId: spec.deploymentId, spec }, run)).toBe("seeded");
    expect(await seeder.ensureSeeded({ deploymentId: spec.deploymentId, spec }, run)).toBe("skipped");
  });
});

describe("HTTP fakes of the external services", () => {
  const started: FakeHttpService[] = [];
  const track = <T extends FakeHttpService>(service: T): T => {
    started.push(service);
    return service;
  };
  afterEach(async () => {
    await Promise.all(started.splice(0).map(service => service.stop()));
  });
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  test("Apprise records stateful and stateless notifications", async () => {
    const apprise = track(createFakeApprise());
    expect((await post(`${apprise.url}/notify/acorn`, { title: "t", body: "b", type: "failure" })).status).toBe(200);
    expect((await post(`${apprise.url}/notify`, { body: "b", urls: "json://x" })).status).toBe(200);
    expect((await post(`${apprise.url}/notify`, { body: "b" })).status).toBe(400);
    apprise.failNext(1, 500);
    expect((await post(`${apprise.url}/notify/acorn`, { body: "b" })).status).toBe(500);
    expect(apprise.notifications.map(entry => entry.key)).toEqual(["acorn", undefined]);
  });

  test("Pushover checks the token and the user", async () => {
    const pushover = track(createFakePushover());
    const form = (fields: Record<string, string>) =>
      fetch(`${pushover.url}/1/messages.json`, { method: "POST", body: new URLSearchParams(fields) });
    expect((await form({ token: "fake-app-token", user: "fake-user-key", message: "hi" })).status).toBe(200);
    const refused = await form({ token: "bad", user: "fake-user-key", message: "hi" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { status: number }).status).toBe(0);
    expect(pushover.messages).toEqual([expect.objectContaining({ message: "hi" })]);
  });

  test("Loki and OTLP receive batches", async () => {
    const loki = track(createFakeLoki());
    const push = { streams: [{ stream: { resource: "r1" }, values: [["1700000000000000000", "hello"]] }] };
    expect((await post(`${loki.url}/loki/api/v1/push`, push)).status).toBe(204);
    expect(loki.lines({ resource: "r1" })).toEqual(["hello"]);
    const otlp = track(createFakeOtlp());
    const logs = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "line" } }] }] }] };
    expect((await post(`${otlp.url}/v1/logs`, logs)).status).toBe(200);
    expect(otlp.lines()).toEqual(["line"]);
  });

  test("Infisical logs in with Universal Auth, then serves raw secrets", async () => {
    const infisical = track(createFakeInfisical());
    infisical.set({ workspaceId: "ws", environment: "prod" }, "DB_PASSWORD", "v1");
    infisical.set({ workspaceId: "ws", environment: "prod" }, "DB_PASSWORD", "v2");
    const login = await post(`${infisical.url}/api/v1/auth/universal-auth/login`, {
      clientId: "fake-client-id",
      clientSecret: "fake-client-secret",
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    const auth = { authorization: `Bearer ${accessToken}` };
    const one = await fetch(`${infisical.url}/api/v3/secrets/raw/DB_PASSWORD?workspaceId=ws&environment=prod`, {
      headers: auth,
    });
    expect(await one.json()).toMatchObject({ secret: { secretKey: "DB_PASSWORD", secretValue: "v2", version: 2 } });
    const all = await fetch(`${infisical.url}/api/v3/secrets/raw?workspaceId=ws&environment=prod`, { headers: auth });
    expect(((await all.json()) as { secrets: unknown[] }).secrets).toHaveLength(1);
    expect((await fetch(`${infisical.url}/api/v3/secrets/raw?workspaceId=ws&environment=prod`)).status).toBe(401);
  });

  test("Doppler serves the secrets of its service token's config", async () => {
    const doppler = track(createFakeDoppler());
    doppler.set("API_KEY", "k");
    const headers = { authorization: "Bearer dp.st.fake" };
    const one = await fetch(`${doppler.url}/v3/configs/config/secret?name=API_KEY`, { headers });
    expect(await one.json()).toMatchObject({ name: "API_KEY", value: { raw: "k" } });
    expect((await fetch(`${doppler.url}/v3/configs/config/secret?name=NOPE`, { headers })).status).toBe(404);
    expect((await fetch(`${doppler.url}/v3/configs/config/secrets`)).status).toBe(401);
  });
});
