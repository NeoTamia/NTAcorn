import { createHmac, generateKeyPairSync, randomBytes, verify, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS, type GitHubAppManifest } from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { createPayloads, type FakeGitHubPayloads } from "./payloads";
import { commit, initRepository, readBlob, resolveRef, git, type CommitInput } from "./repositories";

// Fake GitHub (spec M3-D): an Elysia server with the subset of the REST API NTAcorn uses (App and
// its JWT, installations and their tokens, repositories and contents, check runs and statuses,
// Deployments), the manifest flow, git repositories cloned over file://, and signed webhook
// deliveries. Tests change its state directly and assert on what it recorded.

export type AccountType = "User" | "Organization";

export interface FakeAccount {
  id: number;
  login: string;
  type: AccountType;
}

export interface FakeApp {
  id: number;
  slug: string;
  name: string;
  owner: FakeAccount;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  /** PKCS#1 ("RSA PRIVATE KEY") like GitHub, or PKCS#8 with `privateKeyFormat`. */
  privateKeyPem: string;
  publicKey: KeyObject;
  /** Webhook URL of the manifest: the default target of deliver(). */
  hookUrl?: string | undefined;
  manifest?: GitHubAppManifest | undefined;
  createdAt: string;
}

export interface FakeInstallation {
  id: number;
  account: FakeAccount;
  repositoryIds: number[];
  suspendedAt?: string | undefined;
  createdAt: string;
}

export interface FakeRepository {
  id: number;
  owner: FakeAccount;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  /** Working directory of the repository. */
  dir: string;
  /** `file://` URL to clone it. */
  cloneUrl: string;
}

export interface IssuedToken {
  token: string;
  installationId: number;
  expiresAt: Date;
}

export interface FakeCheckRun {
  id: number;
  name: string;
  headSha: string;
  status: "queued" | "in_progress" | "completed";
  /** Set when completed. */
  conclusion: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required" | null;
}

export interface FakeCommitStatus {
  id: number;
  context: string;
  state: "pending" | "success" | "failure" | "error";
  targetUrl?: string | undefined;
  createdAt: string;
}

export interface FakeDeploymentStatus {
  id: number;
  state: string;
  environmentUrl?: string | undefined;
  logUrl?: string | undefined;
  description?: string | undefined;
  createdAt: string;
}

export interface FakeDeployment {
  id: number;
  repository: string;
  ref: string;
  sha: string;
  environment: string;
  transientEnvironment: boolean;
  productionEnvironment: boolean;
  description?: string | undefined;
  payload: unknown;
  createdAt: string;
  statuses: FakeDeploymentStatus[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  auth: "app" | "installation" | "none" | "invalid";
}

export interface FakeDelivery {
  deliveryId: string;
  event: string;
  url: string;
  body: string;
  signature: string;
  status: number;
}

export interface FailureRule {
  method?: string | undefined;
  path: string | RegExp;
  status: number;
  /** Seconds, sent as Retry-After. */
  retryAfter?: number | undefined;
  /** How many matching requests fail. Default 1. */
  times?: number | undefined;
}

export interface FakeGitHubOptions {
  /** Default 0: a free port. */
  port?: number | undefined;
  hostname?: string | undefined;
  /** Format of the App private key. Default pkcs1, as GitHub. */
  privateKeyFormat?: "pkcs1" | "pkcs8" | undefined;
  /** Lifetime of installation tokens. Default one hour, as GitHub. */
  tokenTtlMs?: number | undefined;
}

export interface FakeGitHub {
  /** Origin of both the REST API and the web pages. */
  readonly url: string;
  readonly port: number;
  readonly app: FakeApp | undefined;
  readonly installations: FakeInstallation[];
  readonly repositories: FakeRepository[];
  readonly tokens: IssuedToken[];
  readonly requests: RecordedRequest[];
  readonly deliveries: FakeDelivery[];
  /** Webhook payload builders, shaped like GitHub's. */
  readonly payloads: FakeGitHubPayloads;
  /**
   * What GitHub does once the user confirms the App of a manifest: the App exists and the code to
   * convert is returned (also reached through POST /settings/apps/new).
   */
  createManifestCode(manifest?: Partial<GitHubAppManifest>, options?: { owner?: string | undefined }): string;
  /** Creates the App directly, without the manifest flow. */
  createApp(options?: { name?: string | undefined; owner?: string | undefined; hookUrl?: string | undefined }): FakeApp;
  addRepository(options: {
    owner: string;
    name: string;
    private?: boolean | undefined;
    defaultBranch?: string | undefined;
    files?: Record<string, string> | undefined;
    /** Copies a directory (tests/fixtures/sample-app) as the first commit. */
    fromDirectory?: string | undefined;
  }): Promise<FakeRepository>;
  repository(fullName: string): FakeRepository;
  /** A new commit on `branch` (created from the default branch). Returns its SHA. */
  commit(fullName: string, input: Partial<CommitInput> & { files: CommitInput["files"] }): Promise<string>;
  /** A lightweight tag on `sha` (default the default branch). Returns the tagged SHA. */
  tag(fullName: string, tag: string, sha?: string): Promise<string>;
  /** SHA of a branch, tag or SHA. */
  resolve(fullName: string, ref: string): Promise<string>;
  /** Installs the App on an account for these repositories (full names). */
  install(options: {
    account: string;
    accountType?: AccountType | undefined;
    repositories: string[];
  }): FakeInstallation;
  installationFor(fullName: string): FakeInstallation | undefined;
  suspend(installationId: number, suspended?: boolean): void;
  uninstall(installationId: number): void;
  /** Expires every issued token, as if an hour went by. */
  expireTokens(): void;
  /** Adds or replaces (by name) a check run on the commit. */
  setCheckRun(
    fullName: string,
    sha: string,
    run: { name: string } & Partial<Omit<FakeCheckRun, "id" | "name" | "headSha">>
  ): void;
  /** Adds or replaces (by context) a commit status. */
  setStatus(
    fullName: string,
    sha: string,
    status: { context: string; state: FakeCommitStatus["state"]; targetUrl?: string }
  ): void;
  deployments(fullName?: string): FakeDeployment[];
  /** The next matching requests answer `status` (429 and 5xx retries). */
  failNext(rule: FailureRule): void;
  /** Signs the payload with the App webhook secret (HMAC SHA-256) and posts it. */
  deliver(
    event: string,
    payload: unknown,
    options?: {
      url?: string | undefined;
      secret?: string | undefined;
      deliveryId?: string | undefined;
      /** Overrides X-Hub-Signature-256 (invalid signature tests). */
      signature?: string | undefined;
    }
  ): Promise<{ deliveryId: string; response: Response }>;
  /** Posts a recorded delivery again, same id, body and signature. */
  redeliver(deliveryId: string): Promise<Response>;
  stop(): Promise<void>;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "x-github-media-type": "github.v3", ...headers } });
const message = (status: number, text: string) =>
  json(status, { message: text, documentation_url: "https://docs.github.com/rest", status: String(status) });
const now = () => new Date().toISOString();
const base64url = (text: string) => Buffer.from(text, "base64url");

/** Token of `Authorization: Bearer <token>` or `token <token>`. */
function bearer(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  return /^(?:bearer|token)\s+(\S+)$/i.exec(header)?.[1];
}

/** Combined status as GitHub computes it: pending without any status. */
function combinedState(statuses: FakeCommitStatus[]): "pending" | "success" | "failure" {
  if (statuses.length === 0) return "pending";
  if (statuses.some(status => status.state === "failure" || status.state === "error")) return "failure";
  if (statuses.some(status => status.state === "pending")) return "pending";
  return "success";
}

export async function createFakeGitHub(options: FakeGitHubOptions = {}): Promise<FakeGitHub> {
  const root = await mkdtemp(join(tmpdir(), "acorn-fake-github-"));
  const tokenTtlMs = options.tokenTtlMs ?? 3_600_000;
  let nextId = 1000;
  const id = () => (nextId += 1);

  const accounts = new Map<string, FakeAccount>();
  const installations: FakeInstallation[] = [];
  const repositories: FakeRepository[] = [];
  const tokens: IssuedToken[] = [];
  const requests: RecordedRequest[] = [];
  const deliveries: FakeDelivery[] = [];
  const manifestCodes = new Map<string, FakeApp>();
  const checkRuns = new Map<string, FakeCheckRun[]>();
  const statuses = new Map<string, FakeCommitStatus[]>();
  const deploymentList: FakeDeployment[] = [];
  const failures: (FailureRule & { left: number })[] = [];
  let app: FakeApp | undefined;
  let origin = "";

  const account = (login: string, type: AccountType = "Organization"): FakeAccount => {
    const known = accounts.get(login.toLowerCase());
    if (known) return known;
    const created = { id: id(), login, type };
    accounts.set(login.toLowerCase(), created);
    return created;
  };
  const findRepository = (owner: string, name: string) =>
    repositories.find(repo => repo.fullName.toLowerCase() === `${owner}/${name}`.toLowerCase());
  const repository = (fullName: string): FakeRepository => {
    const [owner = "", name = ""] = fullName.split("/");
    const found = findRepository(owner, name);
    if (!found) throw new Error(`Unknown fake repository ${fullName}`);
    return found;
  };
  const commitKey = (repo: FakeRepository, sha: string) => `${repo.id}@${sha}`;

  function newApp(input: { name: string; owner: string; hookUrl?: string | undefined; manifest?: GitHubAppManifest }) {
    const format = options.privateKeyFormat ?? "pkcs1";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const appId = id();
    app = {
      id: appId,
      slug: input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, ""),
      name: input.name,
      owner: account(input.owner, "User"),
      clientId: `Iv1.${randomBytes(8).toString("hex")}`,
      clientSecret: randomBytes(20).toString("hex"),
      webhookSecret: randomBytes(20).toString("hex"),
      privateKeyPem: privateKey.export({ type: format, format: "pem" }).toString(),
      publicKey,
      hookUrl: input.hookUrl,
      manifest: input.manifest,
      createdAt: now(),
    };
    return app;
  }

  // JSON shapes of GitHub's REST API (subset).
  const accountJson = (owner: FakeAccount) => ({
    login: owner.login,
    id: owner.id,
    node_id: `U_${owner.id}`,
    type: owner.type,
    html_url: `${origin}/${owner.login}`,
  });
  const repositoryJson = (repo: FakeRepository) => ({
    id: repo.id,
    node_id: `R_${repo.id}`,
    name: repo.name,
    full_name: repo.fullName,
    private: repo.private,
    owner: accountJson(repo.owner),
    html_url: `${origin}/${repo.fullName}`,
    clone_url: repo.cloneUrl,
    default_branch: repo.defaultBranch,
    fork: false,
  });
  const appJson = (current: FakeApp) => ({
    id: current.id,
    slug: current.slug,
    node_id: `A_${current.id}`,
    client_id: current.clientId,
    owner: accountJson(current.owner),
    name: current.name,
    description: current.manifest?.description ?? "",
    external_url: current.manifest?.url ?? origin,
    html_url: `${origin}/apps/${current.slug}`,
    created_at: current.createdAt,
    updated_at: current.createdAt,
    permissions: current.manifest?.default_permissions ?? GITHUB_APP_PERMISSIONS,
    events: current.manifest?.default_events ?? [...GITHUB_APP_EVENTS],
  });
  const installationJson = (installation: FakeInstallation) => ({
    id: installation.id,
    account: accountJson(installation.account),
    app_id: app?.id,
    app_slug: app?.slug,
    target_type: installation.account.type,
    target_id: installation.account.id,
    repository_selection: "selected",
    permissions: app?.manifest?.default_permissions ?? GITHUB_APP_PERMISSIONS,
    events: app?.manifest?.default_events ?? [...GITHUB_APP_EVENTS],
    suspended_at: installation.suspendedAt ?? null,
    created_at: installation.createdAt,
    updated_at: installation.createdAt,
    html_url: `${origin}/settings/installations/${installation.id}`,
  });
  const deploymentJson = (deployment: FakeDeployment) => {
    const repo = repository(deployment.repository);
    return {
      id: deployment.id,
      node_id: `DE_${deployment.id}`,
      sha: deployment.sha,
      ref: deployment.ref,
      task: "deploy",
      payload: deployment.payload,
      environment: deployment.environment,
      description: deployment.description ?? null,
      creator: app ? { login: `${app.slug}[bot]`, type: "Bot" } : null,
      created_at: deployment.createdAt,
      updated_at: deployment.statuses.at(-1)?.createdAt ?? deployment.createdAt,
      transient_environment: deployment.transientEnvironment,
      production_environment: deployment.productionEnvironment,
      url: `${origin}/repos/${repo.fullName}/deployments/${deployment.id}`,
      statuses_url: `${origin}/repos/${repo.fullName}/deployments/${deployment.id}/statuses`,
    };
  };
  const deploymentStatusJson = (deployment: FakeDeployment, status: FakeDeploymentStatus) => ({
    id: status.id,
    node_id: `DES_${status.id}`,
    state: status.state,
    environment: deployment.environment,
    environment_url: status.environmentUrl ?? "",
    log_url: status.logUrl ?? "",
    description: status.description ?? "",
    created_at: status.createdAt,
    updated_at: status.createdAt,
    deployment_url: `${origin}/repos/${deployment.repository}/deployments/${deployment.id}`,
  });

  // Authentication: the App JWT (RS256 with the App public key) or an installation token.
  function verifyJwt(token: string): boolean {
    if (!app) return false;
    const [header = "", payload = "", signature = ""] = token.split(".");
    try {
      const head = JSON.parse(base64url(header).toString()) as { alg?: string };
      const claims = JSON.parse(base64url(payload).toString()) as { iss?: unknown; iat?: unknown; exp?: unknown };
      if (head.alg !== "RS256") return false;
      if (!verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), app.publicKey, base64url(signature))) return false;
      const seconds = Math.floor(Date.now() / 1000);
      if (String(claims.iss) !== String(app.id) && claims.iss !== app.clientId) return false;
      if (typeof claims.iat !== "number" || typeof claims.exp !== "number") return false;
      // GitHub refuses a JWT issued in the future or valid more than ten minutes.
      return claims.iat <= seconds + 60 && claims.exp > seconds && claims.exp - claims.iat <= 660;
    } catch {
      return false;
    }
  }
  const asApp = (request: Request): Response | undefined => {
    const token = bearer(request);
    if (!token || !verifyJwt(token)) return message(401, "A JSON web token could not be decoded");
    return undefined;
  };
  const asInstallation = (request: Request): FakeInstallation | Response => {
    const token = bearer(request);
    const issued = tokens.find(entry => entry.token === token);
    if (!issued || issued.expiresAt.getTime() <= Date.now()) return message(401, "Bad credentials");
    const installation = installations.find(entry => entry.id === issued.installationId);
    if (!installation) return message(401, "Bad credentials");
    if (installation.suspendedAt) return message(403, "This installation has been suspended");
    return installation;
  };
  /** The repository when the installation token reaches it; 404 otherwise, as GitHub. */
  const reachable = (request: Request, owner: string, name: string): FakeRepository | Response => {
    const installation = asInstallation(request);
    if (installation instanceof Response) return installation;
    const repo = findRepository(owner, name);
    if (!repo || !installation.repositoryIds.includes(repo.id)) return message(404, "Not Found");
    return repo;
  };

  const server = new Elysia()
    .onRequest(({ request }) => {
      const url = new URL(request.url);
      const token = bearer(request);
      requests.push({
        method: request.method,
        path: url.pathname,
        auth: !token ? "none" : token.startsWith("ghs_") ? "installation" : token.includes(".") ? "app" : "invalid",
      });
      const rule = failures.find(
        entry =>
          entry.left > 0 &&
          (entry.method === undefined || entry.method.toUpperCase() === request.method) &&
          (typeof entry.path === "string" ? entry.path === url.pathname : entry.path.test(url.pathname))
      );
      if (!rule) return undefined;
      rule.left -= 1;
      return json(
        rule.status,
        { message: rule.status === 429 ? "API rate limit exceeded" : "Server Error" },
        rule.retryAfter === undefined ? {} : { "retry-after": String(rule.retryAfter) }
      );
    })

    // Manifest flow (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
    .post("/settings/apps/new", ({ request, body }) => manifestRedirect(request, body, undefined))
    .post("/organizations/:org/settings/apps/new", ({ request, body, params }) =>
      manifestRedirect(request, body, params.org)
    )
    .post("/app-manifests/:code/conversions", ({ params }) => {
      const created = manifestCodes.get(params.code);
      if (!created) return message(404, "Not Found");
      manifestCodes.delete(params.code);
      return json(201, {
        ...appJson(created),
        client_secret: created.clientSecret,
        webhook_secret: created.webhookSecret,
        pem: created.privateKeyPem,
      });
    })

    // App, installations and tokens (App JWT).
    .get("/app", ({ request }) => asApp(request) ?? json(200, appJson(app as FakeApp)))
    .get("/app/installations", ({ request }) => asApp(request) ?? json(200, installations.map(installationJson)))
    .get("/app/installations/:id", ({ request, params }) => {
      const denied = asApp(request);
      if (denied) return denied;
      const installation = installations.find(entry => entry.id === Number(params.id));
      return installation ? json(200, installationJson(installation)) : message(404, "Not Found");
    })
    .get("/repos/:owner/:repo/installation", ({ request, params }) => {
      const denied = asApp(request);
      if (denied) return denied;
      const repo = findRepository(params.owner, params.repo);
      const installation = repo && installations.find(entry => entry.repositoryIds.includes(repo.id));
      return installation ? json(200, installationJson(installation)) : message(404, "Not Found");
    })
    .post("/app/installations/:id/access_tokens", ({ request, params }) => {
      const denied = asApp(request);
      if (denied) return denied;
      const installation = installations.find(entry => entry.id === Number(params.id));
      if (!installation) return message(404, "Not Found");
      if (installation.suspendedAt) return message(403, "This installation has been suspended");
      const issued = {
        token: `ghs_${randomBytes(18).toString("hex")}`,
        installationId: installation.id,
        expiresAt: new Date(Date.now() + tokenTtlMs),
      };
      tokens.push(issued);
      return json(201, {
        token: issued.token,
        expires_at: issued.expiresAt.toISOString(),
        permissions: app?.manifest?.default_permissions ?? GITHUB_APP_PERMISSIONS,
        repository_selection: "selected",
      });
    })

    // Repositories (installation token).
    .get("/installation/repositories", ({ request }) => {
      const installation = asInstallation(request);
      if (installation instanceof Response) return installation;
      const list = repositories.filter(repo => installation.repositoryIds.includes(repo.id)).map(repositoryJson);
      return json(200, { total_count: list.length, repository_selection: "selected", repositories: list });
    })
    .get("/repos/:owner/:repo", ({ request, params }) => {
      const repo = reachable(request, params.owner, params.repo);
      return repo instanceof Response ? repo : json(200, repositoryJson(repo));
    })
    .get("/repos/:owner/:repo/contents/*", async ({ request, params, query }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const path = decodeURIComponent(params["*"]);
      const sha = await resolveRef(repo.dir, typeof query.ref === "string" ? query.ref : repo.defaultBranch);
      const bytes = sha ? await readBlob(repo.dir, sha, path) : null;
      if (!bytes) return message(404, "Not Found");
      // GitHub wraps the base64 content every 60 characters.
      const content = Buffer.from(bytes).toString("base64").replace(/.{60}/g, "$&\n");
      return json(200, {
        type: "file",
        encoding: "base64",
        size: bytes.length,
        name: path.split("/").at(-1),
        path,
        content,
        sha: createHmac("sha1", "blob").update(bytes).digest("hex"),
        html_url: `${origin}/${repo.fullName}/blob/${sha}/${path}`,
      });
    })

    // CI: check runs and combined status, set by the tests.
    .get("/repos/:owner/:repo/commits/:ref/check-runs", async ({ request, params }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const sha = await resolveRef(repo.dir, params.ref);
      if (!sha) return message(422, "No commit found for SHA");
      const runs = checkRuns.get(commitKey(repo, sha)) ?? [];
      return json(200, {
        total_count: runs.length,
        check_runs: runs.map(run => ({
          id: run.id,
          name: run.name,
          head_sha: run.headSha,
          status: run.status,
          conclusion: run.conclusion,
          app: { slug: "ci" },
        })),
      });
    })
    .get("/repos/:owner/:repo/commits/:ref/status", async ({ request, params }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const sha = await resolveRef(repo.dir, params.ref);
      if (!sha) return message(422, "No commit found for SHA");
      const list = statuses.get(commitKey(repo, sha)) ?? [];
      return json(200, {
        state: combinedState(list),
        sha,
        total_count: list.length,
        statuses: list.map(status => ({
          id: status.id,
          context: status.context,
          state: status.state,
          target_url: status.targetUrl ?? null,
          created_at: status.createdAt,
        })),
        repository: repositoryJson(repo),
      });
    })

    // Deployments API (NTA-19), recorded for assertions.
    .post("/repos/:owner/:repo/deployments", async ({ request, params, body }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const input = (body ?? {}) as Record<string, unknown>;
      const ref = typeof input.ref === "string" ? input.ref : "";
      const sha = ref ? await resolveRef(repo.dir, ref) : null;
      if (!sha) return message(422, `No ref found for: ${ref}`);
      const environment = typeof input.environment === "string" ? input.environment : "production";
      const deployment: FakeDeployment = {
        id: id(),
        repository: repo.fullName,
        ref,
        sha,
        environment,
        transientEnvironment: input.transient_environment === true,
        productionEnvironment: input.production_environment === true || environment === "production",
        description: typeof input.description === "string" ? input.description : undefined,
        payload: input.payload ?? {},
        createdAt: now(),
        statuses: [],
      };
      deploymentList.push(deployment);
      return json(201, deploymentJson(deployment));
    })
    .get("/repos/:owner/:repo/deployments", ({ request, params, query }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const list = deploymentList
        .filter(entry => entry.repository === repo.fullName)
        .filter(entry => (typeof query.environment === "string" ? entry.environment === query.environment : true))
        .filter(entry => (typeof query.sha === "string" ? entry.sha === query.sha : true))
        .filter(entry => (typeof query.ref === "string" ? entry.ref === query.ref : true))
        .toReversed();
      return json(200, list.map(deploymentJson));
    })
    .post("/repos/:owner/:repo/deployments/:id/statuses", ({ request, params, body }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const deployment = deploymentList.find(
        entry => entry.id === Number(params.id) && entry.repository === repo.fullName
      );
      if (!deployment) return message(404, "Not Found");
      const input = (body ?? {}) as Record<string, unknown>;
      const states = ["error", "failure", "inactive", "in_progress", "queued", "pending", "success"];
      if (typeof input.state !== "string" || !states.includes(input.state)) return message(422, "Invalid state");
      const status: FakeDeploymentStatus = {
        id: id(),
        state: input.state,
        environmentUrl: typeof input.environment_url === "string" ? input.environment_url : undefined,
        logUrl: typeof input.log_url === "string" ? input.log_url : undefined,
        description: typeof input.description === "string" ? input.description : undefined,
        createdAt: now(),
      };
      deployment.statuses.push(status);
      // auto_inactive (default true): earlier successful deployments of the environment go inactive.
      if (status.state === "success" && input.auto_inactive !== false)
        for (const other of deploymentList)
          if (
            other !== deployment &&
            other.repository === deployment.repository &&
            other.environment === deployment.environment &&
            other.statuses.at(-1)?.state === "success"
          )
            other.statuses.push({ id: id(), state: "inactive", createdAt: now() });
      return json(201, deploymentStatusJson(deployment, status));
    })
    .get("/repos/:owner/:repo/deployments/:id/statuses", ({ request, params }) => {
      const repo = reachable(request, params.owner, params.repo);
      if (repo instanceof Response) return repo;
      const deployment = deploymentList.find(
        entry => entry.id === Number(params.id) && entry.repository === repo.fullName
      );
      if (!deployment) return message(404, "Not Found");
      return json(
        200,
        deployment.statuses.toReversed().map(status => deploymentStatusJson(deployment, status))
      );
    });

  function manifestRedirect(request: Request, body: unknown, organization: string | undefined): Response {
    const state = new URL(request.url).searchParams.get("state") ?? "";
    const field = (body as { manifest?: unknown } | undefined)?.manifest;
    let manifest: Partial<GitHubAppManifest>;
    try {
      manifest = typeof field === "string" ? (JSON.parse(field) as Partial<GitHubAppManifest>) : {};
    } catch {
      return message(422, "Invalid manifest");
    }
    if (!manifest.redirect_url) return message(422, "The manifest needs a redirect_url");
    const code = fake.createManifestCode(manifest, { owner: organization });
    const target = new URL(manifest.redirect_url);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: target.toString() } });
  }

  const listener = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch: request => server.handle(request),
  });
  origin = `http://${listener.hostname}:${listener.port}`;

  async function post(delivery: Omit<FakeDelivery, "status">): Promise<Response> {
    const response = await fetch(delivery.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "GitHub-Hookshot/fake",
        "x-github-event": delivery.event,
        "x-github-delivery": delivery.deliveryId,
        "x-github-hook-id": "1",
        "x-github-hook-installation-target-type": "integration",
        "x-github-hook-installation-target-id": String(app?.id ?? 0),
        "x-hub-signature-256": delivery.signature,
      },
      body: delivery.body,
    });
    deliveries.push({ ...delivery, status: response.status });
    return response;
  }

  const fake: FakeGitHub = {
    get url() {
      return origin;
    },
    get port() {
      return Number(listener.port);
    },
    get app() {
      return app;
    },
    installations,
    repositories,
    tokens,
    requests,
    deliveries,
    payloads: createPayloads({
      origin: () => origin,
      repository: fullName => repositoryJson(repository(fullName)),
      account: login => accountJson(account(login)),
      installationFor: fullName => fake.installationFor(fullName)?.id,
      installation: installation => installationJson(installation),
      repositoriesOf: installation =>
        repositories.filter(repo => installation.repositoryIds.includes(repo.id)).map(repositoryJson),
    }),
    createManifestCode(manifest = {}, codeOptions = {}) {
      const created = newApp({
        name: manifest.name ?? "NTAcorn test",
        owner: codeOptions.owner ?? "admin",
        hookUrl: manifest.hook_attributes?.url,
        manifest: {
          name: manifest.name ?? "NTAcorn test",
          url: manifest.url ?? origin,
          hook_attributes: manifest.hook_attributes ?? { url: "" },
          redirect_url: manifest.redirect_url ?? "",
          public: manifest.public ?? false,
          default_permissions: manifest.default_permissions ?? { ...GITHUB_APP_PERMISSIONS },
          default_events: manifest.default_events ?? [...GITHUB_APP_EVENTS],
          ...(manifest.description ? { description: manifest.description } : {}),
        },
      });
      const code = randomBytes(10).toString("hex");
      manifestCodes.set(code, created);
      return code;
    },
    createApp(appOptions = {}) {
      return newApp({
        name: appOptions.name ?? "NTAcorn test",
        owner: appOptions.owner ?? "admin",
        hookUrl: appOptions.hookUrl,
      });
    },
    async addRepository(input) {
      const owner = account(input.owner);
      const defaultBranch = input.defaultBranch ?? "main";
      const fullName = `${owner.login}/${input.name}`;
      if (findRepository(owner.login, input.name)) throw new Error(`The fake repository ${fullName} exists`);
      const dir = join(root, owner.login, input.name);
      await initRepository(dir, { defaultBranch, files: input.files, fromDirectory: input.fromDirectory });
      const repo: FakeRepository = {
        id: id(),
        owner,
        name: input.name,
        fullName,
        private: input.private ?? true,
        defaultBranch,
        dir,
        cloneUrl: pathToFileURL(dir).toString(),
      };
      repositories.push(repo);
      return repo;
    },
    repository,
    async commit(fullName, input) {
      const repo = repository(fullName);
      return commit(repo.dir, repo.defaultBranch, {
        branch: input.branch ?? repo.defaultBranch,
        files: input.files,
        message: input.message,
      });
    },
    async tag(fullName, tag, sha) {
      const repo = repository(fullName);
      const target = sha ?? (await fake.resolve(fullName, repo.defaultBranch));
      await git(repo.dir, ["tag", tag, target]);
      return target;
    },
    async resolve(fullName, ref) {
      const sha = await resolveRef(repository(fullName).dir, ref);
      if (!sha) throw new Error(`Unknown ref ${ref} in ${fullName}`);
      return sha;
    },
    install(input) {
      const installation: FakeInstallation = {
        id: id(),
        account: account(input.account, input.accountType),
        repositoryIds: input.repositories.map(fullName => repository(fullName).id),
        createdAt: now(),
      };
      installations.push(installation);
      return installation;
    },
    installationFor(fullName) {
      const repo = repository(fullName);
      return installations.find(entry => entry.repositoryIds.includes(repo.id));
    },
    suspend(installationId, suspended = true) {
      const installation = installations.find(entry => entry.id === installationId);
      if (installation) installation.suspendedAt = suspended ? now() : undefined;
    },
    uninstall(installationId) {
      const index = installations.findIndex(entry => entry.id === installationId);
      if (index >= 0) installations.splice(index, 1);
    },
    expireTokens() {
      for (const token of tokens) token.expiresAt = new Date(0);
    },
    setCheckRun(fullName, sha, run) {
      const repo = repository(fullName);
      const key = commitKey(repo, sha);
      const runs = (checkRuns.get(key) ?? []).filter(entry => entry.name !== run.name);
      const status = run.status ?? (run.conclusion ? "completed" : "in_progress");
      runs.push({ id: id(), name: run.name, headSha: sha, status, conclusion: run.conclusion ?? null });
      checkRuns.set(key, runs);
    },
    setStatus(fullName, sha, status) {
      const repo = repository(fullName);
      const key = commitKey(repo, sha);
      const list = (statuses.get(key) ?? []).filter(entry => entry.context !== status.context);
      list.push({
        id: id(),
        context: status.context,
        state: status.state,
        targetUrl: status.targetUrl,
        createdAt: now(),
      });
      statuses.set(key, list);
    },
    deployments(fullName) {
      return fullName
        ? deploymentList.filter(entry => entry.repository === repository(fullName).fullName)
        : deploymentList;
    },
    failNext(rule) {
      failures.push({ ...rule, left: rule.times ?? 1 });
    },
    async deliver(event, payload, deliverOptions = {}) {
      const url = deliverOptions.url ?? app?.hookUrl;
      if (!url) throw new Error("deliver() needs a url when the App has no webhook URL");
      const secret = deliverOptions.secret ?? app?.webhookSecret;
      if (!secret && !deliverOptions.signature) throw new Error("deliver() needs an App or a secret to sign with");
      const body = JSON.stringify(payload);
      const deliveryId = deliverOptions.deliveryId ?? crypto.randomUUID();
      const signature =
        deliverOptions.signature ??
        `sha256=${createHmac("sha256", secret ?? "")
          .update(body)
          .digest("hex")}`;
      const response = await post({ deliveryId, event, url, body, signature });
      return { deliveryId, response };
    },
    async redeliver(deliveryId) {
      const delivery = deliveries.find(entry => entry.deliveryId === deliveryId);
      if (!delivery) throw new Error(`Unknown delivery ${deliveryId}`);
      return post(delivery);
    },
    async stop() {
      await listener.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
  return fake;
}

export type { FakeGitHubPayloads } from "./payloads";
