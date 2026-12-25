import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeGitHub, type FakeGitHub } from "@/github";

// The fake GitHub as lots P, Q and S use it: the manifest flow, the App JWT, installation tokens,
// contents, CI, Deployments, clones and signed deliveries. Port 18570 is reserved for S5.

const SAMPLE_APP = fileURLToPath(new URL("../../../../tests/fixtures/sample-app", import.meta.url));
const REPO = "neotamia/sample-app";

let github: FakeGitHub;
let scratch: string;

beforeAll(async () => {
  github = await createFakeGitHub({ port: 18570 });
  scratch = await mkdtemp(join(tmpdir(), "acorn-fake-github-test-"));
});
afterAll(async () => {
  await github.stop();
  await rm(scratch, { recursive: true, force: true });
});

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");
function appJwt(privateKeyPem: string, claims: Record<string, unknown> = {}): string {
  const seconds = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: github.app?.id, ...claims }));
  return `${header}.${payload}.${b64url(sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKeyPem))}`;
}
const api = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${github.url}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
async function installationToken(installationId: number): Promise<string> {
  const response = await api(
    `/app/installations/${installationId}/access_tokens`,
    appJwt(github.app?.privateKeyPem ?? ""),
    {
      method: "POST",
    }
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { token: string }).token;
}

describe("manifest flow and App JWT", () => {
  test("the manifest form redirects with a single-use code that converts to the App", async () => {
    const manifest = {
      name: "NTAcorn test",
      url: "https://acorn.example.com",
      hook_attributes: { url: "http://127.0.0.1:1/api/v1/webhooks/github" },
      redirect_url: "https://acorn.example.com/api/v1/git/github/app/callback",
      public: false,
      default_permissions: { contents: "read", deployments: "write" },
      default_events: ["push"],
    };
    const form = new URLSearchParams({ manifest: JSON.stringify(manifest) });
    const created = await fetch(`${github.url}/settings/apps/new?state=s-123`, {
      method: "POST",
      body: form,
      redirect: "manual",
    });
    expect(created.status).toBe(302);
    const location = new URL(created.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(manifest.redirect_url);
    expect(location.searchParams.get("state")).toBe("s-123");
    const code = location.searchParams.get("code") ?? "";

    const conversion = await api(`/app-manifests/${code}/conversions`, undefined, { method: "POST" });
    expect(conversion.status).toBe(201);
    const app = (await conversion.json()) as Record<string, unknown>;
    expect(app).toMatchObject({ id: github.app?.id, client_id: github.app?.clientId, name: "NTAcorn test" });
    expect(String(app.pem)).toStartWith("-----BEGIN RSA PRIVATE KEY-----");
    expect(app.webhook_secret).toBe(github.app?.webhookSecret);
    expect(app.permissions).toEqual(manifest.default_permissions);
    expect(github.app?.hookUrl).toBe(manifest.hook_attributes.url);
    expect((await api(`/app-manifests/${code}/conversions`, undefined, { method: "POST" })).status).toBe(404);
  });

  test("GET /app accepts a JWT signed with the App key only", async () => {
    const key = github.app?.privateKeyPem ?? "";
    expect((await api("/app", appJwt(key))).status).toBe(200);
    expect((await api("/app", appJwt(key, { iss: github.app?.clientId }))).status).toBe(200);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      type: "pkcs1",
      format: "pem",
    });
    expect((await api("/app", appJwt(other.toString()))).status).toBe(401);
    const seconds = Math.floor(Date.now() / 1000);
    expect((await api("/app", appJwt(key, { iat: seconds - 700, exp: seconds - 100 }))).status).toBe(401);
    expect((await api("/app", appJwt(key, { exp: seconds + 3600 }))).status).toBe(401);
    expect((await api("/app")).status).toBe(401);
  });
});

describe("installations, repositories and contents", () => {
  test("an installation token reads the repositories it was granted", async () => {
    await github.addRepository({ owner: "neotamia", name: "sample-app", fromDirectory: SAMPLE_APP });
    await github.addRepository({ owner: "neotamia", name: "private-other" });
    const installation = github.install({ account: "neotamia", repositories: [REPO] });
    const token = await installationToken(installation.id);

    const list = (await (await api("/installation/repositories", token)).json()) as {
      repositories: { full_name: string; default_branch: string }[];
    };
    expect(list.repositories.map(repo => [repo.full_name, repo.default_branch])).toEqual([[REPO, "main"]]);
    expect((await api(`/repos/${REPO}`, token)).status).toBe(200);
    expect((await api("/repos/neotamia/private-other", token)).status).toBe(404);
    const found = (await (
      await api(`/repos/${REPO}/installation`, appJwt(github.app?.privateKeyPem ?? ""))
    ).json()) as {
      id: number;
    };
    expect(found.id).toBe(installation.id);

    const content = (await (await api(`/repos/${REPO}/contents/paas.yaml?ref=main`, token)).json()) as {
      encoding: string;
      content: string;
    };
    expect(content.encoding).toBe("base64");
    expect(Buffer.from(content.content, "base64").toString()).toBe(
      await readFile(join(SAMPLE_APP, "paas.yaml"), "utf8")
    );
    expect((await api(`/repos/${REPO}/contents/missing.yaml`, token)).status).toBe(404);

    github.expireTokens();
    expect((await api(`/repos/${REPO}`, token)).status).toBe(401);
    github.suspend(installation.id);
    const suspended = await api(
      `/app/installations/${installation.id}/access_tokens`,
      appJwt(github.app?.privateKeyPem ?? ""),
      {
        method: "POST",
      }
    );
    expect(suspended.status).toBe(403);
    github.suspend(installation.id, false);
  });

  test("commits and tags are served at their SHA and cloned over file://", async () => {
    const sha = await github.commit(REPO, {
      branch: "feature",
      files: { "paas.yaml": "version: 1\nbuild:\n  type: image\n  image: nginx\n" },
    });
    const tagged = await github.tag(REPO, "v1.0.0");
    expect(await github.resolve(REPO, "feature")).toBe(sha);
    expect(await github.resolve(REPO, "v1.0.0")).toBe(tagged);
    const token = await installationToken(github.installationFor(REPO)?.id ?? 0);
    const atSha = (await (await api(`/repos/${REPO}/contents/paas.yaml?ref=${sha}`, token)).json()) as {
      content: string;
    };
    expect(Buffer.from(atSha.content, "base64").toString()).toContain("image: nginx");

    const target = join(scratch, "clone");
    const clone = Bun.spawnSync({ cmd: ["git", "clone", "--quiet", github.repository(REPO).cloneUrl, target] });
    expect(clone.exitCode).toBe(0);
    const checkout = Bun.spawnSync({ cmd: ["git", "-C", target, "checkout", "--quiet", sha] });
    expect(checkout.exitCode).toBe(0);
    expect(await readFile(join(target, "paas.yaml"), "utf8")).toContain("image: nginx");
  });
});

describe("CI and Deployments", () => {
  test("check runs and the combined status are those the test sets", async () => {
    const sha = await github.resolve(REPO, "main");
    const token = await installationToken(github.installationFor(REPO)?.id ?? 0);
    const combined = async () =>
      ((await (await api(`/repos/${REPO}/commits/${sha}/status`, token)).json()) as { state: string }).state;
    expect(await combined()).toBe("pending");
    github.setStatus(REPO, sha, { context: "ci/lint", state: "pending" });
    github.setCheckRun(REPO, sha, { name: "test" });
    expect(await combined()).toBe("pending");
    github.setStatus(REPO, sha, { context: "ci/lint", state: "success" });
    github.setCheckRun(REPO, sha, { name: "test", conclusion: "failure" });
    expect(await combined()).toBe("success");
    const runs = (await (await api(`/repos/${REPO}/commits/main/check-runs`, token)).json()) as {
      check_runs: { name: string; status: string; conclusion: string | null }[];
    };
    expect(runs.check_runs).toEqual([
      expect.objectContaining({ name: "test", status: "completed", conclusion: "failure" }),
    ]);
  });

  test("deployments and their statuses are recorded, earlier ones go inactive", async () => {
    const token = await installationToken(github.installationFor(REPO)?.id ?? 0);
    const create = async (ref: string) =>
      (await (
        await api(`/repos/${REPO}/deployments`, token, {
          method: "POST",
          body: JSON.stringify({
            ref,
            environment: "preview/pr-3",
            transient_environment: true,
            auto_merge: false,
            required_contexts: [],
          }),
        })
      ).json()) as { id: number; sha: string };
    const status = (deploymentId: number, body: Record<string, unknown>) =>
      api(`/repos/${REPO}/deployments/${deploymentId}/statuses`, token, { method: "POST", body: JSON.stringify(body) });

    const first = await create("main");
    expect(first.sha).toBe(await github.resolve(REPO, "main"));
    expect((await status(first.id, { state: "in_progress" })).status).toBe(201);
    await status(first.id, { state: "success", environment_url: "https://web-pr-3-shop.preview.example.com" });
    const second = await create("feature");
    await status(second.id, { state: "success", environment_url: "https://web-pr-3-shop.preview.example.com" });

    const recorded = github.deployments(REPO).filter(entry => entry.environment === "preview/pr-3");
    expect(recorded.map(entry => entry.statuses.map(update => update.state))).toEqual([
      ["in_progress", "success", "inactive"],
      ["success"],
    ]);
    expect(recorded[0]?.transientEnvironment).toBe(true);
    expect(recorded[0]?.statuses[1]?.environmentUrl).toBe("https://web-pr-3-shop.preview.example.com");
    expect((await status(first.id, { state: "done" })).status).toBe(422);
    expect(
      (
        await api(`/repos/${REPO}/deployments`, token, {
          method: "POST",
          body: JSON.stringify({ ref: "no-such-branch" }),
        })
      ).status
    ).toBe(422);
  });

  test("failNext answers 429 with Retry-After, then the API answers again", async () => {
    github.failNext({ path: "/app", status: 429, retryAfter: 1 });
    github.failNext({ method: "GET", path: /^\/app$/, status: 502, times: 1 });
    const key = github.app?.privateKeyPem ?? "";
    const limited = await api("/app", appJwt(key));
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "1"]);
    expect((await api("/app", appJwt(key))).status).toBe(502);
    expect((await api("/app", appJwt(key))).status).toBe(200);
  });
});

describe("webhook deliveries", () => {
  test("deliver signs the body with the App secret; redeliver repeats the same delivery", async () => {
    const received: { headers: Headers; body: string }[] = [];
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push({ headers: request.headers, body: await request.text() });
        return new Response(null, { status: 202 });
      },
    });
    try {
      const url = `http://127.0.0.1:${receiver.port}/api/v1/webhooks/github`;
      const sha = await github.resolve(REPO, "main");
      const payload = github.payloads.push(REPO, { ref: "refs/heads/main", after: sha });
      const { deliveryId, response } = await github.deliver("push", payload, { url });
      expect(response.status).toBe(202);
      const [first] = received;
      expect(first?.headers.get("x-github-event")).toBe("push");
      expect(first?.headers.get("x-github-delivery")).toBe(deliveryId);
      const expected = `sha256=${createHmac("sha256", github.app?.webhookSecret ?? "")
        .update(first?.body ?? "")
        .digest("hex")}`;
      expect(first?.headers.get("x-hub-signature-256")).toBe(expected);
      expect(JSON.parse(first?.body ?? "{}")).toMatchObject({
        ref: "refs/heads/main",
        after: sha,
        repository: { full_name: REPO, id: github.repository(REPO).id },
        installation: { id: github.installationFor(REPO)?.id },
      });

      await github.redeliver(deliveryId);
      expect(received[1]?.headers.get("x-github-delivery")).toBe(deliveryId);
      expect(received[1]?.body).toBe(first?.body);
      await github.deliver("push", payload, { url, signature: "sha256=00" });
      expect(received[2]?.headers.get("x-hub-signature-256")).toBe("sha256=00");
      expect(github.deliveries.map(delivery => delivery.status)).toEqual([202, 202, 202]);
    } finally {
      await receiver.stop(true);
    }
  });

  test("payload builders: forks, CI and installations", () => {
    const pullRequest = github.payloads.pullRequest(REPO, {
      action: "opened",
      number: 3,
      headSha: "a".repeat(40),
      headRef: "feature",
      forkOwner: "stranger",
    }) as {
      pull_request: { head: { repo: { full_name: string; fork: boolean } }; base: { repo: { full_name: string } } };
    };
    expect(pullRequest.pull_request.head.repo).toMatchObject({ full_name: "stranger/sample-app", fork: true });
    expect(pullRequest.pull_request.base.repo.full_name).toBe(REPO);
    expect(github.payloads.checkSuite(REPO, { sha: "a".repeat(40) })).toMatchObject({
      action: "completed",
      check_suite: { conclusion: "success", head_sha: "a".repeat(40) },
    });
    const installation = github.installationFor(REPO);
    if (!installation) throw new Error("installed above");
    expect(github.payloads.installation(installation, "created")).toMatchObject({
      action: "created",
      installation: { id: installation.id, account: { login: "neotamia" } },
      repositories: [{ full_name: REPO }],
    });
  });
});
