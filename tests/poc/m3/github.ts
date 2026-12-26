// The GitHub side of the M3 acceptance (tests/poc/m3.ts): the fake GitHub of S5 (spec M3-D), run in
// the script's process on its reserved port, with the `sample-app` repository and what a user or a
// CI does on GitHub: create the App from the manifest page, install it, push, tag, open and update
// pull requests, report check runs and statuses. Every change that GitHub announces through a
// webhook is delivered, signed with the App's webhook secret, to the URL of the App's manifest.
//
// Nothing here acts on NTAcorn: the API only sees what the real GitHub would send it.
import { readFile } from "node:fs/promises";
import {
  createFakeGitHub,
  type FakeDeployment,
  type FakeGitHub,
  type FakeRepository,
} from "../../../packages/test-utils/src/github/index";
import { FIXTURE, check } from "../harness";

export const OWNER = "acme";
export const REPOSITORY = `${OWNER}/sample-app`;
/** The account a forked pull request comes from (I34). */
export const FORK_OWNER = "mallory";
const ZERO_SHA = "0".repeat(40);

export type CiOutcome = "pending" | "success" | "failure";

export interface Delivered {
  deliveryId: string;
  status: number;
  body: string;
}

export interface GitHubDriver {
  readonly fake: FakeGitHub;
  readonly repository: FakeRepository;
  /**
   * What the browser does with the page of `acorn git app setup`: posts its form to GitHub, which
   * creates the App and redirects back to the API callback, which the browser then follows.
   */
  submitManifestPage(page: string): Promise<{ callback: URL; status: number }>;
  /** Installs the App on the `acme` account for `sample-app`, and delivers `installation`. */
  install(): Promise<Delivered>;
  /** Commits on a branch and delivers its `push`. */
  push(branch: string, files: Record<string, string>, message: string): Promise<{ sha: string } & Delivered>;
  /** Tags a commit and delivers the tag's `push`. */
  pushTag(tag: string, sha: string): Promise<Delivered>;
  /** Sets the check run `build` and the status `ci/test` of a commit, delivering both events. */
  ci(sha: string, outcome: CiOutcome): Promise<void>;
  /**
   * Delivers `pull_request`. GitHub keeps every pull request head at `refs/pull/<n>/head` of the
   * base repository, forks included: the driver writes that ref before announcing the head.
   */
  pullRequest(input: {
    action: "opened" | "synchronize" | "reopened" | "closed";
    number: number;
    headRef: string;
    headSha: string;
    fork?: boolean;
  }): Promise<Delivered>;
  /** A commit made in a fork: only reachable through `refs/pull/<n>/head` of the base repository. */
  forkCommit(number: number, files: Record<string, string>): Promise<string>;
  /** Delivers a payload with a forged signature (criterion 7). */
  deliverForged(event: string, payload: unknown): Promise<Delivered>;
  redeliver(deliveryId: string): Promise<Delivered>;
  /** GitHub deployments of `sample-app`, oldest first, for one GitHub environment. */
  deployments(environment?: string): FakeDeployment[];
  /** Statuses of a deployment, oldest first (GitHub lists them newest first). */
  statesOf(deployment: FakeDeployment): string[];
  /** The values that must never leave the API: the App's private key and secrets, issued tokens. */
  secrets(): string[];
  stop(): Promise<void>;
}

const decodeEntities = (text: string): string =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");

async function asDelivered(result: { deliveryId: string; response: Response }): Promise<Delivered> {
  return { deliveryId: result.deliveryId, status: result.response.status, body: await result.response.text() };
}

/** A webhook the API accepted: 202, answered before the work is done (spec M3 4). */
export function accepted(delivery: Delivered, what: string): Delivered {
  check(delivery.status === 202, `${what}: the API answered ${delivery.status} ${delivery.body.slice(0, 200)}`);
  return delivery;
}

export async function startGitHub(port: number): Promise<GitHubDriver> {
  const fake = await createFakeGitHub({ port, hostname: "127.0.0.1" });
  const repository = await fake.addRepository({
    owner: OWNER,
    name: "sample-app",
    private: true,
    fromDirectory: FIXTURE,
  });
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", ...args], {
      cwd: repository.dir,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    check(code === 0, `git ${args[0]} in the fake repository: ${stderr.trim()}`);
  };
  const deliver = async (event: string, payload: unknown) => asDelivered(await fake.deliver(event, payload));

  const driver: GitHubDriver = {
    fake,
    repository,
    async submitManifestPage(page) {
      const html = await readFile(page, "utf8");
      const action = /<form[^>]*\saction="([^"]+)"/.exec(html)?.[1];
      const manifest = /<input[^>]*\sname="manifest"[^>]*\svalue="([^"]*)"/.exec(html)?.[1];
      check(action && manifest, "the manifest page has no form with a manifest field");
      const target = new URL(decodeEntities(action));
      check(target.origin === fake.url, `the manifest page posts to ${target.origin}, not to the GitHub URL`);
      const created = await fetch(target, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ manifest: decodeEntities(manifest) }),
        redirect: "manual",
      });
      const location = created.headers.get("location");
      check(created.status === 302 && location, `GitHub answered ${created.status} to the manifest`);
      const callback = new URL(location);
      const back = await fetch(callback, { redirect: "manual" });
      await back.arrayBuffer();
      return { callback, status: back.status };
    },
    async install() {
      const installation = fake.install({ account: OWNER, accountType: "Organization", repositories: [REPOSITORY] });
      return deliver("installation", fake.payloads.installation(installation, "created"));
    },
    async push(branch, files, message) {
      const before = await fake.resolve(REPOSITORY, branch).catch(() => ZERO_SHA);
      const sha = await fake.commit(REPOSITORY, { branch, files, message });
      const delivered = await deliver(
        "push",
        fake.payloads.push(REPOSITORY, { ref: `refs/heads/${branch}`, before, after: sha })
      );
      return { sha, ...delivered };
    },
    async pushTag(tag, sha) {
      await fake.tag(REPOSITORY, tag, sha);
      return deliver("push", fake.payloads.push(REPOSITORY, { ref: `refs/tags/${tag}`, after: sha }));
    },
    async ci(sha, outcome) {
      const conclusion = outcome === "pending" ? null : outcome;
      const status = outcome === "pending" ? "in_progress" : "completed";
      fake.setCheckRun(REPOSITORY, sha, { name: "build", status, conclusion });
      fake.setStatus(REPOSITORY, sha, { context: "ci/test", state: outcome });
      accepted(
        await deliver("check_run", fake.payloads.checkRun(REPOSITORY, { sha, name: "build", status, conclusion })),
        "check_run"
      );
      accepted(
        await deliver("status", fake.payloads.status(REPOSITORY, { sha, state: outcome, context: "ci/test" })),
        "status"
      );
    },
    async pullRequest(input) {
      await git("update-ref", `refs/pull/${input.number}/head`, input.headSha);
      return deliver(
        "pull_request",
        fake.payloads.pullRequest(REPOSITORY, {
          action: input.action,
          number: input.number,
          headRef: input.headRef,
          headSha: input.headSha,
          ...(input.fork ? { forkOwner: FORK_OWNER, sender: FORK_OWNER } : {}),
        })
      );
    },
    async forkCommit(number, files) {
      // A branch only to make the commit, removed at once: the base repository then reaches the
      // commit through refs/pull/<n>/head alone, as on GitHub.
      const branch = `fork-${FORK_OWNER}-${number}`;
      const sha = await fake.commit(REPOSITORY, { branch, files, message: `Change from ${FORK_OWNER}` });
      await git("update-ref", `refs/pull/${number}/head`, sha);
      await git("branch", "--quiet", "-D", branch);
      return sha;
    },
    async deliverForged(event, payload) {
      return asDelivered(await fake.deliver(event, payload, { signature: `sha256=${"0".repeat(64)}` }));
    },
    async redeliver(deliveryId) {
      const response = await fake.redeliver(deliveryId);
      return { deliveryId, status: response.status, body: await response.text() };
    },
    deployments(environment) {
      return fake
        .deployments(REPOSITORY)
        .filter(deployment => environment === undefined || deployment.environment === environment)
        .toSorted((a, b) => a.id - b.id);
    },
    statesOf(deployment) {
      return deployment.statuses.toSorted((a, b) => a.id - b.id).map(status => status.state);
    },
    secrets() {
      const app = fake.app;
      if (!app) return [];
      // Any line of the key body is enough to recognize a leak, whatever the framing around it.
      const keyLines = app.privateKeyPem.split("\n").filter(line => line.length >= 40 && !line.startsWith("-----"));
      return [app.webhookSecret, app.clientSecret, ...keyLines, ...fake.tokens.map(token => token.token)];
    },
    stop: () => fake.stop(),
  };
  return driver;
}
