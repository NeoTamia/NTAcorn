import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { splitCommand } from "@/args";
import { COMMANDS, run } from "@/cli";
import { manifestPage, manifestPagePath, normalizeRepositoryPath, parseRepository } from "@/commands/git";
import { parseTtl } from "@/commands/previews";
import { writeConfig } from "@/config";
import { CliError, describeError } from "@/errors";
import type { GitService } from "../../../api/src/control-plane/git";
import { createFakeApi, makeIo, withHome } from "./support/fake-api";
import { TOKEN, addResource, createInMemoryApi, createState, type FakeState } from "./support/fake-control-plane";
import {
  MANIFEST_STATE,
  SHA,
  addGitApp,
  addPreview,
  createFakeGitService,
  createGitState,
  type GitState,
} from "./support/fake-git";

type Result = { code: number; out: string; err: string };
type Acorn = (...argv: string[]) => Promise<Result>;

// The API logs every request on the console.
const quiet = [spyOn(console, "info"), spyOn(console, "error")];
beforeAll(() => quiet.forEach(spy => spy.mockImplementation(() => {})));
afterAll(() => quiet.forEach(spy => spy.mockRestore()));

/** A logged-in CLI against the API app in memory, with the fake Git service. */
function session(body: (context: { state: FakeState; git: GitState; home: string; acorn: Acorn }) => Promise<void>) {
  return withHome(async home => {
    const state = createState();
    const git = createGitState();
    const service = createFakeGitService(state, git) as GitService;
    const fetcher = createInMemoryApi(state, { git: service });
    await writeConfig(home, { url: "http://acorn.test", token: TOKEN });
    const acorn: Acorn = async (...argv) => {
      const io = makeIo({ home, fetcher });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    await body({ state, git, home, acorn });
  });
}

const production = (state: FakeState) => String(state.environments[0]?.id);
const project = (state: FakeState) => String(state.projects[0]?.id);

/** An Eden error carrying a problem document. */
const problem = (status: number, code: string) => ({
  status,
  value: { code, title: "Title", status, type: code.toLowerCase() },
});

const names = new Set(COMMANDS.map(command => command.name));
const isCommand = (words: string[]) => names.has(words.join(" "));

describe("git command parsing", () => {
  test("finds the three-word git app commands and the two-word ones", () => {
    expect(splitCommand(["git", "app", "setup", "--org", "neotamia"], isCommand, 3)).toEqual({
      words: ["git", "app", "setup"],
      rest: ["--org", "neotamia"],
    });
    expect(splitCommand(["resource", "link", "api", "neotamia/shop"], isCommand, 3)).toEqual({
      words: ["resource", "link"],
      rest: ["api", "neotamia/shop"],
    });
    expect(splitCommand(["--json", "-p", "shop", "preview", "approve", "12"], isCommand, 3)).toEqual({
      words: ["preview", "approve"],
      rest: ["--json", "-p", "shop", "12"],
    });
  });

  test("rejects missing, extra and invalid arguments before calling the API", () =>
    session(async ({ acorn }) => {
      const cases: [string[], string][] = [
        [["git", "app", "setup", "extra"], "Unexpected argument: extra"],
        [["resource", "link", "api"], "Missing <owner/repo>"],
        [["resource", "link", "api", "not-a-repo"], 'Expected <owner/repo>, got "not-a-repo"'],
        [["resource", "link", "api", "neotamia/shop", "--path", "../x"], "--path must be relative"],
        [["resource", "link", "api", "neotamia/shop", "--installation", "abc"], "--installation takes the numeric"],
        [["resource", "repo"], "Missing <resource>"],
        [["trigger", "add", "api"], "Pass exactly one of --branch and --tag"],
        [["trigger", "add", "api", "--branch", "main", "--tag", "v*"], "Pass exactly one of --branch and --tag"],
        [["trigger", "add", "api", "--branch", "refs/heads/main"], "without refs/"],
        [["trigger", "add", "api", "--tag", "v 1"], "cannot hold spaces"],
        [["trigger", "remove", "api"], "is not a trigger id"],
        [["preview", "approve", "twelve"], "Expected a pull request number"],
        [["preview", "destroy"], "Missing <pr>"],
        [["preview", "policy", "--enable", "--disable"], "Pass --enable or --disable, not both"],
        [["preview", "policy", "--ttl", "1w"], "--ttl expects a duration"],
        [["preview", "policy", "--max", "500"], "--max must be an integer between 1 and 100"],
        [["preview", "policy", "--basic-auth", "a b:file"], "the user without spaces"],
        [["var", "set", "A=1", "--profile", "preview", "--resource", "api"], "--profile applies to environment"],
        [["var", "list", "--profile", "staging"], "--profile must be one of default, preview"],
      ];
      const results = await Promise.all(cases.map(([argv]) => acorn(...argv)));
      results.forEach((result, index) => {
        const [argv, message] = cases[index] as [string[], string];
        expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
        expect(result.err).toContain(message);
        expect(result.err).toContain("Usage: acorn");
      });
    }));

  test("documents the commands", () =>
    session(async ({ acorn }) => {
      const help = (await acorn("--help")).out;
      for (const name of ["git app setup", "git repos", "resource link", "trigger add", "preview policy"])
        expect(help).toContain(`  ${name}`);
      expect((await acorn("preview", "policy", "--help")).out).toContain(
        "[--basic-auth <user>:<password file> | --no-basic-auth]"
      );
    }));

  test("parses repositories, paths and TTLs", () => {
    expect(parseRepository("neotamia/shop")).toEqual({ owner: "neotamia", repo: "shop" });
    expect(parseRepository("https://github.com/neotamia/shop.git")).toEqual({ owner: "neotamia", repo: "shop" });
    expect(parseRepository("git@github.com:neotamia/shop.git")).toEqual({ owner: "neotamia", repo: "shop" });
    expect(() => parseRepository("neotamia/shop/api")).toThrow(CliError);
    expect(normalizeRepositoryPath("./services/api/")).toBe("services/api");
    expect(() => normalizeRepositoryPath("/abs")).toThrow(CliError);
    expect(parseTtl("7d")).toBe("168h");
    expect(parseTtl("90m")).toBe("90m");
    expect(() => parseTtl("0h")).toThrow(CliError);
  });

  test("the manifest page escapes the manifest and keeps the state on the creation URL", () => {
    const page = manifestPage({
      url: "https://github.test/settings/apps/new",
      manifest: {
        name: 'NTAcorn "<test>"',
        url: "https://acorn.test",
        hook_attributes: { url: "https://acorn.test/api/v1/webhooks/github" },
        redirect_url: "https://acorn.test/cb?a=1&b=2",
        public: false,
        default_permissions: {},
        default_events: [],
      },
      state: MANIFEST_STATE,
      expiresAt: new Date(),
    });
    expect(page).toContain(`action="https://github.test/settings/apps/new?state=${MANIFEST_STATE}"`);
    expect(page).toContain("&quot;NTAcorn \\&quot;&lt;test&gt;\\&quot;&quot;");
    expect(page).toContain("cb?a=1&amp;b=2");
    expect(page).not.toContain("<test>");
  });

  test("every M3 error code says what to do next", () => {
    const expected: Record<string, [number, string]> = {
      GIT_APP_NOT_CONFIGURED: [409, "acorn git app setup"],
      REPOSITORY_NOT_ACCESSIBLE: [403, "acorn git repos"],
      PREVIEW_LIMIT_REACHED: [409, "acorn preview destroy <pr>"],
      PREVIEW_FORK_NOT_APPROVED: [403, "acorn preview approve <pr>"],
      TRIGGER_PATTERN_INVALID: [422, "release/*"],
      WEBHOOK_SIGNATURE_INVALID: [401, "webhook secret"],
      NOT_IMPLEMENTED: [501, "does not serve it yet"],
    };
    for (const [code, [status, hint]] of Object.entries(expected)) {
      const { message, exitCode } = describeError(problem(status, code));
      expect(message).toStartWith(`Title (${code})\n`);
      expect(message).toContain(hint);
      expect(exitCode).toBe(1);
    }
  });
});

describe("acorn git app", () => {
  test("setup writes the manifest page with mode 0600 and explains the next steps", () =>
    session(async ({ git, home, acorn }) => {
      const result = await acorn("git", "app", "setup", "--org", "neotamia", "--name", "NTAcorn test");
      expect(result).toMatchObject({ code: 0, err: "" });
      expect(git.manifests).toEqual([{ organization: "neotamia", name: "NTAcorn test" }]);
      const page = manifestPagePath(home);
      expect(result.out).toContain(`file://${page}\n`);
      expect(result.out).toContain(
        "It sends the manifest to https://github.test/organizations/neotamia/settings/apps/new."
      );
      expect(result.out).toContain("an owner of the neotamia organization");
      expect(result.out).toContain("acorn git app show");
      expect(result.out).toContain("until 2026-12-25T11:00:00Z");
      // The state authenticates the callback: it stays in the page, out of the terminal.
      expect(result.out).not.toContain(MANIFEST_STATE);
      expect((await stat(page)).mode & 0o777).toBe(0o600);
      const html = await readFile(page, "utf8");
      expect(html).toContain(`state=${MANIFEST_STATE}`);
      expect(html).toContain('name="manifest"');

      const json = JSON.parse((await acorn("git", "app", "setup", "--json")).out);
      expect(json).toMatchObject({ page, state: MANIFEST_STATE, manifest: { name: "NTAcorn acorn.test" } });
      expect(git.manifests[1]).toEqual({});
    }));

  test("show explains a missing App, then shows it and its installations without secrets", () =>
    session(async ({ git, acorn }) => {
      const missing = await acorn("git", "app", "show");
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("No Git App is configured (GIT_APP_NOT_CONFIGURED)");
      expect(missing.err).toContain("acorn git app setup");

      addGitApp(git);
      const shown = await acorn("git", "app", "show");
      expect(shown.code).toBe(0);
      expect(shown.out).toMatch(/^Slug\s+ntacorn-acorn-test\n/);
      expect(shown.out).toMatch(/App ID\s+4242\n/);
      expect(shown.out).toMatch(/Install\s+https:\/\/github\.test\/apps\/ntacorn-acorn-test\/installations\/new\n/);
      expect(shown.out).toMatch(/neotamia\s+Organization\s+2\s+active\s+101\n/);
      expect(shown.out).toMatch(/octo\s+User\s+0\s+suspended 2026-12-25T11:00:00Z\s+102\n/);
      const json = JSON.parse((await acorn("git", "app", "show", "--json")).out);
      expect(json.app).toMatchObject({ appId: 4242, slug: "ntacorn-acorn-test" });
      expect(json.installations).toHaveLength(2);
      expect(Object.keys(json.app)).not.toContain("privateKey");
      expect(JSON.stringify(json)).not.toMatch(/secret|private_?key|pem/i);
    }));

  test("remove forgets the App", () =>
    session(async ({ git, acorn }) => {
      addGitApp(git);
      const removed = await acorn("git", "app", "remove");
      expect(removed.code).toBe(0);
      expect(removed.out).toContain("Removed the GitHub App ntacorn-acorn-test");
      expect(removed.out).toContain("https://github.test/apps/ntacorn-acorn-test");
      expect(git.app).toBeUndefined();
    }));

  test("git repos lists every installation's repositories, or one", () =>
    session(async ({ git, acorn }) => {
      addGitApp(git);
      const all = await acorn("git", "repos");
      expect(all.out).toMatch(/^REPOSITORY\s+VISIBILITY\s+DEFAULT BRANCH\s+ACCOUNT\s+INSTALLATION\s+REPO ID\n/);
      expect(all.out).toMatch(/neotamia\/docs\s+public\s+-\s+neotamia\s+101\s+9002\n/);
      expect(all.out).toMatch(/neotamia\/shop\s+private\s+main\s+neotamia\s+101\s+9001\n/);

      const one = JSON.parse((await acorn("git", "repos", "--installation", "neotamia", "--json")).out);
      expect(one.map((row: { fullName: string }) => row.fullName)).toEqual(["neotamia/docs", "neotamia/shop"]);
      expect(one[1]).toMatchObject({ repoId: 9001, installationId: 101, account: "neotamia" });
      expect((await acorn("git", "repos", "--installation", "102")).out).toBe("No repository granted to the App.\n");
      const unknown = await acorn("git", "repos", "--installation", "nobody");
      expect(unknown.err).toContain('No installation "nobody". Known: neotamia (101), octo (102).');
    }));
});

describe("acorn resource link", () => {
  test("links, shows and unlinks the repository of a resource", () =>
    session(async ({ state, git, acorn }) => {
      addGitApp(git);
      const api = addResource(state, production(state), "api");
      expect((await acorn("resource", "repo", "api")).out).toBe(
        "No repository linked to api. Link one with `acorn resource link api <owner/repo>`.\n"
      );
      expect((await acorn("resource", "repo", "api", "--json")).out).toBe("null\n");

      const linked = await acorn("resource", "link", "api", "https://github.com/neotamia/shop", "--path", "./api/");
      expect(linked.code).toBe(0);
      expect(linked.out).toBe(
        "Linked api to neotamia/shop (path api), default branch main.\n" +
          "Deploy on push with `acorn trigger add api --branch main`.\n"
      );
      expect(git.links[0]).toMatchObject({ resourceId: api.id, owner: "neotamia", repo: "shop", path: "api" });

      const shown = await acorn("resource", "repo", "api");
      expect(shown.out).toMatch(
        /^Repository\s+neotamia\/shop\nPath\s+api\nDefault branch\s+main\nInstallation\s+101\n/
      );
      const json = JSON.parse((await acorn("resource", "repo", "api", "--json")).out);
      expect(json).toMatchObject({
        owner: "neotamia",
        repo: "shop",
        repoId: 9001,
        createdAt: "2026-12-25T10:00:00.000Z",
      });

      const unlinked = await acorn("resource", "unlink", "api");
      expect(unlinked.out).toBe("Unlinked the repository of api.\n");
      expect(git.links).toHaveLength(0);
    }));

  test("explains a repository the App cannot reach", () =>
    session(async ({ state, git, acorn }) => {
      addGitApp(git);
      addResource(state, production(state), "api");
      const refused = await acorn("resource", "link", "api", "someone/else");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("Repository not accessible (REPOSITORY_NOT_ACCESSIBLE)");
      expect(refused.err).toContain("Install the App on its account");
      const wrongInstallation = await acorn("resource", "link", "api", "neotamia/shop", "--installation", "102");
      expect(wrongInstallation.err).toContain("(REPOSITORY_NOT_ACCESSIBLE)");
    }));
});

describe("acorn project installations (lot J7, M13)", () => {
  test("allows, lists and denies the installations a project may link repositories from", () =>
    session(async ({ state, git, acorn }) => {
      addGitApp(git);
      expect((await acorn("project", "installations", "list")).out).toContain("No installation allowed for");

      const allowed = await acorn("project", "installations", "allow", "neotamia");
      expect(allowed.code).toBe(0);
      expect(allowed.out).toMatch(/may now link repositories of neotamia \(101\)\.\n$/);
      expect(git.allowed).toEqual([expect.objectContaining({ projectId: project(state), installationId: 101 })]);
      expect((await acorn("project", "installations", "allow", "102")).code).toBe(0);

      const listed = await acorn("project", "installations", "list");
      expect(listed.out).toMatch(/^ACCOUNT\s+TYPE\s+INSTALLATION\s+STATE\s+ALLOWED\n/);
      expect(listed.out).toMatch(/neotamia\s+Organization\s+101\s+active\s/);
      const json = JSON.parse((await acorn("project", "installations", "list", "--json")).out);
      expect(json.map((item: { installationId: number }) => item.installationId)).toEqual([101, 102]);

      const denied = await acorn("project", "installations", "deny", "101");
      expect(denied.out).toContain("the resources already linked keep their repository");
      expect(git.allowed.map(item => item.installationId)).toEqual([102]);
      const again = await acorn("project", "installations", "deny", "101");
      expect(again.code).toBe(1);
      expect(again.err).toContain("(NOT_FOUND)");
      const unknown = await acorn("project", "installations", "allow", "nobody");
      expect(unknown.err).toContain('No installation "nobody". Known: neotamia (101), octo (102).');
      expect((await acorn("project", "installations", "allow")).err).toContain("Missing <installation>");
    }));

  test("a refused link says who may allow the installation", () => {
    const { message, exitCode } = describeError(problem(403, "GIT_INSTALLATION_NOT_ALLOWED"));
    expect(exitCode).toBe(1);
    expect(message).toContain("acorn project installations allow");
  });
});

describe("acorn trigger", () => {
  test("adds, lists and removes branch and tag triggers", () =>
    session(async ({ state, git, acorn }) => {
      const api = addResource(state, production(state), "api");
      const branch = await acorn("trigger", "add", "api", "--branch", "main");
      expect(branch.code).toBe(0);
      expect(branch.out).toMatch(
        /^Added trigger branch main on api \([0-9a-f-]+\): deploys once the CI of the commit passes\.\n$/
      );
      const tag = JSON.parse(
        (await acorn("trigger", "add", "api", "--tag", "v*", "--ignore-ci", "--disabled", "--json")).out
      );
      expect(tag).toMatchObject({
        kind: "tag",
        pattern: "v*",
        requireCiPass: false,
        enabled: false,
        environmentId: production(state),
      });
      expect(git.triggers.map(item => [item.resourceId, item.kind, item.pattern])).toEqual([
        [api.id, "branch", "main"],
        [api.id, "tag", "v*"],
      ]);

      const list = await acorn("trigger", "list", "api");
      expect(list.out).toMatch(/^KIND\s+PATTERN\s+CI\s+ENABLED\s+CREATED\s+ID\n/);
      expect(list.out).toMatch(/branch\s+main\s+required\s+yes\s+2026-12-25T10:00:00Z\s+/);
      expect(list.out).toMatch(/tag\s+v\*\s+ignored\s+no\s+/);
      expect(JSON.parse((await acorn("trigger", "list", "api", "--json")).out)).toHaveLength(2);

      const byPattern = await acorn("trigger", "remove", "api", "--tag", "v*");
      expect(byPattern.out).toBe(`Removed trigger tag v* (${tag.id}).\n`);
      const byId = JSON.parse((await acorn("trigger", "remove", String(git.triggers[0]?.id), "--json")).out);
      expect(byId).toMatchObject({ accepted: { status: "accepted" } });
      expect(git.triggers).toHaveLength(0);
      expect((await acorn("trigger", "list", "api")).out).toContain("No trigger on api.");
      expect((await acorn("trigger", "remove", "api", "--branch", "main")).err).toContain(
        'No branch trigger "main" on api.'
      );
    }));
});

describe("acorn preview", () => {
  test("policy shows the defaults, then changes them with the password read from a file", () =>
    session(async ({ state, git, home, acorn }) => {
      const shown = await acorn("preview", "policy", "shop");
      expect(shown.out).toMatch(
        /^Preview policy of shop:\nPreviews\s+disabled\nTemplate\s+staging if it exists, else production\n/
      );
      expect(shown.out).toMatch(/TTL\s+168h without activity\n/);
      expect(shown.out).toMatch(/Basic auth\s+none\n/);

      const password = "correct horse battery staple";
      const file = join(home, "preview-password");
      await writeFile(file, `${password}\n`, { mode: 0o600 });
      const changed = await acorn(
        "preview",
        "policy",
        "shop",
        "--enable",
        "--template",
        "production",
        "--ttl",
        "3d",
        "--max",
        "5",
        "--basic-auth",
        `preview:${file}`
      );
      expect(changed).toMatchObject({ code: 0, err: "" });
      expect(changed.out).toMatch(/Previews\s+enabled\nTemplate\s+production\nTTL\s+72h without activity\n/);
      expect(changed.out).toMatch(/Basic auth\s+user preview \(password stored encrypted\)\nMax concurrent\s+5\n/);
      expect(git.policies.get(project(state))).toEqual({
        policy: expect.objectContaining({ enabled: true, templateEnvironmentId: production(state), ttl: "72h" }),
        password,
      });

      // Other changes keep every field, the password included, and nothing ever prints it.
      const json = await acorn("preview", "policy", "--ignore-ci", "--json");
      expect(JSON.parse(json.out)).toMatchObject({
        enabled: true,
        ttl: "72h",
        maxConcurrent: 5,
        requireCiPass: false,
        basicAuth: { user: "preview" },
      });
      expect(git.policies.get(project(state))?.password).toBe(password);
      for (const output of [shown, changed, json]) expect(output.out + output.err).not.toContain(password);

      const otherUser = await acorn("preview", "policy", "--basic-auth", "someone");
      expect(otherUser.code).toBe(2);
      expect(otherUser.err).toContain("--basic-auth someone needs a password file");

      const removed = await acorn("preview", "policy", "--no-basic-auth", "--disable");
      expect(removed.out).toMatch(/Previews\s+disabled\n/);
      expect(removed.out).toMatch(/Basic auth\s+none\n/);
      expect(git.policies.get(project(state))?.password).toBeUndefined();
    }));

  test("policy refuses a short password and warns about a readable file", () =>
    session(async ({ home, acorn }) => {
      const short = join(home, "short");
      await writeFile(short, "short\n", { mode: 0o600 });
      expect((await acorn("preview", "policy", "--basic-auth", `u:${short}`)).err).toContain("8 to 256 characters");
      const open = join(home, "open");
      await writeFile(open, "long enough password", { mode: 0o644 });
      const warned = await acorn("preview", "policy", "--basic-auth", `u:${open}`);
      expect(warned.code).toBe(0);
      expect(warned.err).toContain(`${open} is readable by other users`);
      expect((await acorn("preview", "policy", "--basic-auth", "u:/nonexistent/file")).err).toContain(
        "Cannot read the password file /nonexistent/file."
      );
    }));

  test("list, approve and destroy", () =>
    session(async ({ state, git, acorn }) => {
      expect((await acorn("preview", "list")).out).toContain("No preview in shop.");
      addPreview(git, project(state), {
        pullRequest: 12,
        url: "https://web-pr-12-shop.preview.test",
        expiresAt: new Date("2027-01-01T10:00:00.000Z"),
      });
      addPreview(git, project(state), { pullRequest: 7, state: "awaiting_approval", fork: true, headRef: "patch-1" });
      const list = await acorn("preview", "list");
      expect(list.out).toMatch(
        /^PR\s+STATE\s+ENVIRONMENT\s+URL\s+EXPIRES\s+HEAD\s+FORK\n#7\s+awaiting_approval\s+pr-7\s+-\s+-\s+patch-1@aaaaaaa\s+yes\n/
      );
      expect(list.out).toMatch(
        /#12\s+active\s+pr-12\s+https:\/\/web-pr-12-shop\.preview\.test\s+2027-01-01T10:00:00Z\s+feature\/cart@aaaaaaa\s+no\n/
      );
      const json = JSON.parse((await acorn("preview", "list", "--json")).out);
      expect(json.map((preview: { pullRequest: number }) => preview.pullRequest)).toEqual([7, 12]);
      expect(json[1]).toMatchObject({ headSha: SHA, expiresAt: "2027-01-01T10:00:00.000Z" });

      // NTA-114: the approval names the reviewed head, in full.
      expect((await acorn("preview", "approve", "#7")).err).toContain("--sha expects the full head commit");
      expect((await acorn("preview", "approve", "#7", "--sha", "aaaaaaa")).code).not.toBe(0);
      const moved = await acorn("preview", "approve", "#7", "--sha", "b".repeat(40));
      expect(moved.code).not.toBe(0);
      expect(git.previews.find(item => item.pullRequest === 7)?.state).toBe("awaiting_approval");
      const approved = await acorn("preview", "approve", "#7", "--sha", SHA);
      expect(approved.out).toBe(
        "Approved the preview of PR #7 in shop (patch-1@aaaaaaa): it deploys once the CI of its head commit passes.\n"
      );
      const destroyed = JSON.parse((await acorn("preview", "destroy", "12", "--json")).out);
      expect(destroyed).toEqual({ projectId: project(state), pullRequest: 12, accepted: { status: "accepted" } });
      expect(git.previews.find(item => item.pullRequest === 12)?.state).toBe("deleting");
    }));
});

describe("acorn var --profile", () => {
  test("sends ?profile= on the environment level and names the profile", () =>
    withHome(async home => {
      const api = createFakeApi();
      api.addProject("shop");
      await writeConfig(home, { url: "http://acorn.test", token: TOKEN });
      const acorn = async (...argv: string[]) => {
        const io = makeIo({ home, fetcher: api.fetcher });
        return { code: await run(argv, io), out: io.output() };
      };
      const set = await acorn(
        "var",
        "set",
        "API_URL=https://api.preview.test",
        "--profile",
        "preview",
        "-e",
        "production"
      );
      expect(set).toEqual({ code: 0, out: "Set API_URL on the environment production (preview profile).\n" });
      const calls = api.requests.filter(request => request.path.includes("/variables"));
      expect(calls.map(call => `${call.method} ${call.path.replace(/[0-9a-f-]{36}/, ":id")}`)).toEqual([
        "GET /api/v1/environments/:id/variables?profile=preview",
        "PUT /api/v1/environments/:id/variables?profile=preview",
      ]);
      expect((await acorn("var", "list", "--profile", "preview")).out).toMatch(
        /^KEY\s+VALUE\s+UPDATED\nAPI_URL\s+https:\/\/api\.preview\.test\s+/
      );
      await acorn("var", "list");
      expect(api.requests.at(-1)?.path).toEndWith("/variables");
    }));
});
