// HTTP fakes of the external services of M5 (spec M5 3.1), on Bun.serve so that importing them
// never loads Elysia: Apprise (apprise-api), Pushover, Loki, an OTLP/HTTP collector, Infisical and
// Doppler. Each listens on 127.0.0.1 (port 0 picks a free one), records what it received, and can
// fail the next requests. Shapes follow the public APIs as far as NTAcorn uses them.

export interface RecordedHttpRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  /** Parsed JSON or form body; the raw text when it is neither. */
  body: unknown;
}

export interface FakeHttpService {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedHttpRequest[];
  /** The next `count` requests answer `status` (default 503) before reaching the handler. */
  failNext(count?: number, status?: number): void;
  stop(): Promise<void>;
}

type Handler = (request: RecordedHttpRequest) => Response | Promise<Response>;

async function parseBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text === "") return undefined;
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function serve(port: number, handler: Handler): FakeHttpService {
  let failures = 0;
  let failStatus = 503;
  const requests: RecordedHttpRequest[] = [];
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url);
      const recorded: RecordedHttpRequest = {
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: Object.fromEntries(request.headers),
        body: await parseBody(request),
      };
      requests.push(recorded);
      if (failures > 0) {
        failures -= 1;
        return Response.json({ error: "fake failure" }, { status: failStatus });
      }
      return handler(recorded);
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}`,
    port: Number(listener.port),
    requests,
    failNext(count = 1, status = 503) {
      failures += count;
      failStatus = status;
    },
    async stop() {
      await listener.stop(true);
    },
  };
}

const notFound = () => Response.json({ error: "not found" }, { status: 404 });

// Apprise (apprise-api): POST /notify/<key> (stateful) and POST /notify (stateless `urls`).

export interface AppriseNotification {
  /** The configuration key, absent for a stateless call. */
  key?: string | undefined;
  title?: string | undefined;
  body: string;
  type?: string | undefined;
  tag?: string | undefined;
  urls?: string | undefined;
}

export interface FakeApprise extends FakeHttpService {
  readonly notifications: AppriseNotification[];
}

/** `keys` lists the known configuration keys; another key answers 204 like apprise-api without targets. */
export function createFakeApprise(options: { port?: number; keys?: string[] } = {}): FakeApprise {
  const notifications: AppriseNotification[] = [];
  const keys = new Set(options.keys ?? ["acorn"]);
  const service = serve(options.port ?? 0, request => {
    const match = /^\/notify(?:\/([A-Za-z0-9_-]+))?\/?$/.exec(request.path);
    if (request.method !== "POST" || !match) return notFound();
    const body = (request.body ?? {}) as Record<string, string | undefined>;
    if (!body.body) return Response.json({ error: "body is required" }, { status: 400 });
    const key = match[1];
    if (key === undefined && !body.urls) return Response.json({ error: "urls are required" }, { status: 400 });
    if (key !== undefined && !keys.has(key)) return new Response(null, { status: 204 });
    notifications.push({ key, title: body.title, body: body.body, type: body.type, tag: body.tag, urls: body.urls });
    return Response.json({ success: true });
  });
  return Object.assign(service, { notifications });
}

// Pushover: POST /1/messages.json (form or JSON) with token, user, message, title.

export interface PushoverMessage {
  user: string;
  title?: string | undefined;
  message: string;
  priority?: string | undefined;
  url?: string | undefined;
  device?: string | undefined;
}

export interface FakePushover extends FakeHttpService {
  readonly messages: PushoverMessage[];
}

/** Accepts `token` and `user` only (defaults `fake-app-token`, `fake-user-key`), like Pushover's 400. */
export function createFakePushover(options: { port?: number; token?: string; user?: string } = {}): FakePushover {
  const token = options.token ?? "fake-app-token";
  const user = options.user ?? "fake-user-key";
  const messages: PushoverMessage[] = [];
  const service = serve(options.port ?? 0, request => {
    if (request.method !== "POST" || request.path !== "/1/messages.json") return notFound();
    const body = (request.body ?? {}) as Record<string, string | undefined>;
    const errors: string[] = [];
    if (body.token !== token) errors.push("application token is invalid");
    if (body.user !== user) errors.push("user identifier is not a valid user, group, or subscribed user key");
    if (!body.message) errors.push("message cannot be blank");
    if (errors.length > 0) return Response.json({ status: 0, errors, request: crypto.randomUUID() }, { status: 400 });
    messages.push({
      user: body.user as string,
      title: body.title,
      message: body.message as string,
      priority: body.priority,
      url: body.url,
      device: body.device,
    });
    return Response.json({ status: 1, request: crypto.randomUUID() });
  });
  return Object.assign(service, { messages });
}

// Loki: POST /loki/api/v1/push, JSON `{ streams: [{ stream: labels, values: [[ns, line]] }] }`.

export interface LokiStream {
  stream: Record<string, string>;
  values: [string, string][];
}

export interface FakeLoki extends FakeHttpService {
  /** Every push, as received. */
  readonly pushes: LokiStream[][];
  /** Lines of every push whose labels include `labels`. */
  lines(labels?: Record<string, string>): string[];
}

export function createFakeLoki(options: { port?: number } = {}): FakeLoki {
  const pushes: LokiStream[][] = [];
  const service = serve(options.port ?? 0, request => {
    if (request.method === "GET" && request.path === "/ready") return new Response("ready");
    if (request.method !== "POST" || request.path !== "/loki/api/v1/push") return notFound();
    const streams = (request.body as { streams?: LokiStream[] } | undefined)?.streams;
    if (!Array.isArray(streams)) return Response.json({ error: "streams are required" }, { status: 400 });
    pushes.push(streams);
    return new Response(null, { status: 204 });
  });
  return Object.assign(service, {
    pushes,
    lines(labels: Record<string, string> = {}) {
      return pushes
        .flat()
        .filter(stream => Object.entries(labels).every(([key, value]) => stream.stream[key] === value))
        .flatMap(stream => stream.values.map(([, line]) => line));
    },
  });
}

// OTLP/HTTP logs: POST /v1/logs, JSON `{ resourceLogs: [...] }`.

export interface FakeOtlp extends FakeHttpService {
  /** Every `resourceLogs` array received. */
  readonly exports: unknown[][];
  /** Bodies of every log record received (`body.stringValue`). */
  lines(): string[];
}

export function createFakeOtlp(options: { port?: number } = {}): FakeOtlp {
  const exports: unknown[][] = [];
  const service = serve(options.port ?? 0, request => {
    if (request.method !== "POST" || request.path !== "/v1/logs") return notFound();
    const resourceLogs = (request.body as { resourceLogs?: unknown[] } | undefined)?.resourceLogs;
    if (!Array.isArray(resourceLogs)) return Response.json({ error: "resourceLogs is required" }, { status: 400 });
    exports.push(resourceLogs);
    return Response.json({ partialSuccess: {} });
  });
  type Records = { scopeLogs?: { logRecords?: { body?: { stringValue?: string } }[] }[] };
  return Object.assign(service, {
    exports,
    lines() {
      return exports
        .flat()
        .flatMap(entry => (entry as Records).scopeLogs ?? [])
        .flatMap(scope => scope.logRecords ?? [])
        .flatMap(record => (record.body?.stringValue === undefined ? [] : [record.body.stringValue]));
    },
  });
}

// Infisical: Universal Auth login, then GET /api/v3/secrets/raw[/<name>] with the access token.

export interface FakeInfisicalSecret {
  value: string;
  version: number;
}

export interface FakeInfisical extends FakeHttpService {
  /** Secrets by `<workspaceId>:<environment>:<path>:<name>`. */
  readonly secrets: Map<string, FakeInfisicalSecret>;
  set(scope: { workspaceId: string; environment: string; path?: string }, name: string, value: string): void;
}

export function createFakeInfisical(
  options: { port?: number; clientId?: string; clientSecret?: string } = {}
): FakeInfisical {
  const clientId = options.clientId ?? "fake-client-id";
  const clientSecret = options.clientSecret ?? "fake-client-secret";
  const tokens = new Set<string>();
  const secrets = new Map<string, FakeInfisicalSecret>();
  const keyOf = (workspaceId: string, environment: string, path: string, name: string) =>
    `${workspaceId}:${environment}:${path}:${name}`;
  const view = (name: string, secret: FakeInfisicalSecret) => ({
    secretKey: name,
    secretValue: secret.value,
    version: secret.version,
    type: "shared",
  });
  const service = serve(options.port ?? 0, request => {
    if (request.method === "POST" && request.path === "/api/v1/auth/universal-auth/login") {
      const body = (request.body ?? {}) as Record<string, string | undefined>;
      if (body.clientId !== clientId || body.clientSecret !== clientSecret)
        return Response.json({ message: "Invalid credentials" }, { status: 401 });
      const accessToken = crypto.randomUUID();
      tokens.add(accessToken);
      return Response.json({ accessToken, expiresIn: 7200, tokenType: "Bearer" });
    }
    if (request.method !== "GET" || !request.path.startsWith("/api/v3/secrets/raw")) return notFound();
    if (!tokens.has((request.headers.authorization ?? "").replace(/^Bearer /, "")))
      return Response.json({ message: "Unauthorized" }, { status: 401 });
    const { workspaceId = "", environment = "", secretPath = "/" } = request.query;
    const name = decodeURIComponent(request.path.slice("/api/v3/secrets/raw".length).replace(/^\//, ""));
    if (name) {
      const secret = secrets.get(keyOf(workspaceId, environment, secretPath, name));
      return secret
        ? Response.json({ secret: view(name, secret) })
        : Response.json({ message: "Secret not found" }, { status: 404 });
    }
    const prefix = keyOf(workspaceId, environment, secretPath, "");
    return Response.json({
      secrets: [...secrets]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, secret]) => view(key.slice(prefix.length), secret)),
    });
  });
  return Object.assign(service, {
    secrets,
    set(scope: { workspaceId: string; environment: string; path?: string }, name: string, value: string) {
      const key = keyOf(scope.workspaceId, scope.environment, scope.path ?? "/", name);
      secrets.set(key, { value, version: (secrets.get(key)?.version ?? 0) + 1 });
    },
  });
}

// Doppler: a service token (Bearer) scoped to one project and config; GET /v3/configs/config/secrets,
// /v3/configs/config/secrets/names and /v3/configs/config/secret?name=.

export interface FakeDoppler extends FakeHttpService {
  readonly secrets: Map<string, string>;
  set(name: string, value: string): void;
}

export function createFakeDoppler(
  options: { port?: number; token?: string; project?: string; config?: string } = {}
): FakeDoppler {
  const token = options.token ?? "dp.st.fake";
  const project = options.project ?? "acorn";
  const config = options.config ?? "prd";
  const secrets = new Map<string, string>();
  const view = (name: string, value: string) => ({ name, value: { raw: value, computed: value } });
  const service = serve(options.port ?? 0, request => {
    if ((request.headers.authorization ?? "") !== `Bearer ${token}`)
      return Response.json({ messages: ["Invalid Auth token"], success: false }, { status: 401 });
    if (request.method !== "GET") return notFound();
    if (request.query.project !== undefined && request.query.project !== project)
      return Response.json({ messages: ["Project not found"], success: false }, { status: 404 });
    if (request.query.config !== undefined && request.query.config !== config)
      return Response.json({ messages: ["Config not found"], success: false }, { status: 404 });
    if (request.path === "/v3/configs/config/secrets")
      return Response.json({
        secrets: Object.fromEntries([...secrets].map(([name, value]) => [name, view(name, value).value])),
        success: true,
      });
    if (request.path === "/v3/configs/config/secrets/names")
      return Response.json({ names: [...secrets.keys()], success: true });
    if (request.path === "/v3/configs/config/secret") {
      const name = request.query.name ?? "";
      const value = secrets.get(name);
      return value === undefined
        ? Response.json({ messages: ["Could not find requested secret"], success: false }, { status: 404 })
        : Response.json({ ...view(name, value), success: true });
    }
    return notFound();
  });
  return Object.assign(service, {
    secrets,
    set(name: string, value: string) {
      secrets.set(name, value);
    },
  });
}
