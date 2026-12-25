import { unwrap } from "@neotamia/ntacorn-api-client";
import type {
  GitApp,
  GitAppManifestResult,
  GitInstallation,
  GitRepository,
  PutRepositoryLink,
  RepositoryLink,
} from "@neotamia/ntacorn-contracts";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { positionalArguments, stringOption } from "../args";
import { configDir } from "../config";
import type { Command } from "../context";
import { CliError, problemOf, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { resolveResource } from "../scope";

// GitHub App, installations and repository links of M3 (spec M3 4). The API never returns the
// App's private key, webhook secret or client secret (M3-C), so nothing here can print them.

const GITHUB_ID = /^[1-9][0-9]{0,15}$/;

/** The page that posts the manifest to GitHub, next to the config, readable by its owner only. */
export const manifestPagePath = (home: string): string => join(configDir(home), "github-app-manifest.html");

const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * GitHub's manifest flow needs the browser to POST the manifest as a form field: a URL alone opens
 * an empty "new App" form. The page submits itself, and GitHub redirects back with `state`, which
 * must be on the creation URL.
 */
export function manifestPage(result: GitAppManifestResult): string {
  const action = new URL(result.url);
  if (!action.searchParams.has("state")) action.searchParams.set("state", result.state);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="referrer" content="no-referrer" />
    <title>Create the NTAcorn GitHub App</title>
  </head>
  <body>
    <form id="manifest" method="post" action="${escapeHtml(action.href)}">
      <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(result.manifest))}" />
      <p>Sending the NTAcorn App manifest to GitHub.</p>
      <button type="submit">Continue to GitHub</button>
    </form>
    <script>
      document.getElementById("manifest").submit();
    </script>
  </body>
</html>
`;
}

async function writeManifestPage(home: string, result: GitAppManifestResult): Promise<string> {
  const path = manifestPagePath(home);
  await mkdir(configDir(home), { recursive: true, mode: 0o700 });
  // The page carries the single-use state that authenticates the callback.
  await writeFile(path, manifestPage(result), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export const gitAppSetup: Command = {
  name: "git app setup",
  usage: "acorn git app setup [--org <organization>] [--name <app name>]",
  summary: "Prepare the GitHub App of the instance and print the page that creates it on GitHub",
  options: { org: { type: "string" }, name: { type: "string" } },
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const organization = stringOption(context.args.values, "org");
    const name = stringOption(context.args.values, "name");
    const client = await context.client();
    const result = await unwrap(
      client.api.v1.git.github.app.manifest.post({
        ...(organization === undefined ? {} : { organization }),
        ...(name === undefined ? {} : { name }),
      })
    );
    const page = await writeManifestPage(context.io.home, result);
    const target = new URL(result.url);
    emit(context, { ...result, page }, () => {
      const owner = organization ? `an owner of the ${organization} organization` : "the account that will own the App";
      return (
        `GitHub App manifest ready for "${result.manifest.name}".\n\n` +
        `1. Open this page in a browser signed in to GitHub as ${owner}:\n` +
        `   file://${page}\n` +
        `   It sends the manifest to ${target.origin}${target.pathname}.\n` +
        `2. On GitHub, check the name and create the App.\n` +
        "3. GitHub sends the browser back to NTAcorn, which stores the App's private key and secrets encrypted.\n" +
        "4. Install the App on the accounts and repositories to deploy from its GitHub page.\n" +
        "5. Check with `acorn git app show`, then `acorn git repos`.\n\n" +
        `The page works once, until ${formatDate(result.expiresAt)}. Run this command again for a new one.\n`
      );
    });
  },
};

export function describeApp(app: GitApp): string {
  return renderFields([
    ["Slug", app.slug],
    ["Provider", app.provider],
    ["App ID", String(app.appId)],
    ["Owner", app.ownerLogin ?? "-"],
    ["Client ID", app.clientId],
    ["Page", app.htmlUrl],
    ["Install", `${app.htmlUrl.replace(/\/+$/, "")}/installations/new`],
    ["Created", formatDate(app.createdAt)],
  ]);
}

function renderInstallations(installations: GitInstallation[]): string {
  return renderTable(
    ["ACCOUNT", "TYPE", "REPOSITORIES", "STATUS", "INSTALLATION ID"],
    installations.map(installation => [
      installation.accountLogin,
      installation.accountType,
      String(installation.repositories.length),
      installation.suspendedAt ? `suspended ${formatDate(installation.suspendedAt)}` : "active",
      String(installation.installationId),
    ]),
    "Not installed on any account yet: install the App from its page."
  );
}

export const gitAppShow: Command = {
  name: "git app show",
  usage: "acorn git app show",
  summary: "Show the GitHub App of the instance and its installations (never its secrets)",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const client = await context.client();
    const app = await unwrap(client.api.v1.git.github.app.get());
    const { items } = await unwrap(client.api.v1.git.installations.get());
    emit(
      context,
      { app, installations: items },
      () => `${describeApp(app)}\nInstallations:\n${renderInstallations(items)}`
    );
  },
};

export const gitAppRemove: Command = {
  name: "git app remove",
  usage: "acorn git app remove",
  summary: "Forget the GitHub App: its installations and repository links go with it",
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const client = await context.client();
    const app = await unwrap(client.api.v1.git.github.app.get());
    const accepted = await unwrap(client.api.v1.git.github.app.delete());
    emit(
      context,
      { app, accepted },
      () =>
        `Removed the GitHub App ${app.slug} from NTAcorn, with its installations and repository links.\n` +
        `Resources keep their source but no longer deploy from GitHub. The App itself still exists on GitHub: ` +
        `delete it from ${app.htmlUrl} if it is no longer needed.\n`
    );
  },
};

type RepositoryRow = GitRepository & { installationId: number; account: string };

/** Repositories of an installation, each with the installation it is reached through. */
function rowsOf(installation: GitInstallation, repositories: readonly GitRepository[]): RepositoryRow[] {
  const rows: RepositoryRow[] = [];
  for (const repository of repositories)
    rows.push({ ...repository, installationId: installation.installationId, account: installation.accountLogin });
  return rows;
}

export const gitRepos: Command = {
  name: "git repos",
  usage: "acorn git repos [--installation <installation id|account>]",
  summary: "List the repositories the GitHub App can reach, for every installation or one",
  options: { installation: { type: "string" } },
  async run(context) {
    positionalArguments(context.args.positionals, []);
    const wanted = stringOption(context.args.values, "installation");
    const client = await context.client();
    const { items: installations } = await unwrap(client.api.v1.git.installations.get());
    let rows: RepositoryRow[];
    if (wanted === undefined) {
      rows = installations.flatMap(installation => rowsOf(installation, installation.repositories));
    } else {
      const installation = installations.find(
        item => String(item.installationId) === wanted || item.accountLogin.toLowerCase() === wanted.toLowerCase()
      );
      if (!installation) {
        const known = installations.map(item => `${item.accountLogin} (${item.installationId})`).join(", ");
        throw new CliError(
          `No installation "${wanted}". ${known ? `Known: ${known}.` : "Install the App on GitHub first."}`
        );
      }
      const installationId = String(installation.installationId);
      const { items } = await unwrap(client.api.v1.git.installations({ installationId }).repositories.get());
      rows = rowsOf(installation, items);
    }
    rows.sort((a, b) => a.fullName.localeCompare(b.fullName));
    emit(context, rows, () =>
      renderTable(
        ["REPOSITORY", "VISIBILITY", "DEFAULT BRANCH", "ACCOUNT", "INSTALLATION", "REPO ID"],
        rows.map(row => [
          row.fullName,
          row.private ? "private" : "public",
          row.defaultBranch ?? "-",
          row.account,
          String(row.installationId),
          String(row.repoId),
        ]),
        installations.length === 0
          ? "No installation yet: install the GitHub App on an account (`acorn git app show` gives its page)."
          : "No repository granted to the App."
      )
    );
  },
};

/** `owner/repo`, or a GitHub URL of the repository. */
export function parseRepository(text: string): { owner: string; repo: string } {
  let path = text.trim();
  const url = /^(?:https?:\/\/|git@)(?:www\.)?github\.com[/:](.+)$/i.exec(path);
  if (url?.[1]) path = url[1];
  path = path.replace(/\/+$/, "").replace(/\.git$/, "");
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/.exec(path);
  if (!match?.[1] || !match[2]) throw usageError(`Expected <owner/repo>, got "${text}".`);
  return { owner: match[1], repo: match[2] };
}

/** Monorepo subdirectory, relative to the repository root: `./api/` becomes `api`. */
export function normalizeRepositoryPath(text: string): string {
  const path = text
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (!path || path === ".") throw usageError("--path must name a subdirectory; leave it out for the root.");
  if (path.startsWith("/") || path.split("/").includes(".."))
    throw usageError(`--path must be relative to the repository root, without "..": got "${text}".`);
  return path;
}

const describeLink = (link: RepositoryLink): string =>
  renderFields([
    ["Repository", `${link.owner}/${link.repo}`],
    ["Path", link.path ?? "(root)"],
    ["Default branch", link.defaultBranch],
    ["Installation", String(link.installationId)],
    ["Repo ID", String(link.repoId)],
    ["Linked", formatDate(link.createdAt)],
    ["ID", link.id],
  ]);

export const resourceLink: Command = {
  name: "resource link",
  usage: "acorn resource link <resource> <owner/repo> [--path <dir>] [--installation <installation id>]",
  summary: "Build a resource from a GitHub repository the App can reach (one repository per resource)",
  options: { path: { type: "string" }, installation: { type: "string" } },
  async run(context) {
    const [resourceRef, repository] = positionalArguments(context.args.positionals, ["resource", "owner/repo"]);
    const { owner, repo } = parseRepository(repository);
    const pathOption = stringOption(context.args.values, "path");
    const installation = stringOption(context.args.values, "installation");
    if (installation !== undefined && !GITHUB_ID.test(installation))
      throw usageError("--installation takes the numeric GitHub installation id (`acorn git app show` lists them).");
    const body: PutRepositoryLink = {
      owner,
      repo,
      ...(pathOption === undefined ? {} : { path: normalizeRepositoryPath(pathOption) }),
      ...(installation === undefined ? {} : { installationId: Number(installation) }),
    };
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const link = await unwrap(client.api.v1.resources({ resourceId: resource.id }).repository.put(body));
    emit(
      context,
      link,
      () =>
        `Linked ${resource.slug} to ${link.owner}/${link.repo}` +
        `${link.path ? ` (path ${link.path})` : ""}, default branch ${link.defaultBranch}.\n` +
        `Deploy on push with \`acorn trigger add ${resource.slug} --branch ${link.defaultBranch}\`.\n`
    );
  },
};

export const resourceUnlink: Command = {
  name: "resource unlink",
  usage: "acorn resource unlink <resource>",
  summary: "Remove the repository link of a resource; its triggers no longer fire",
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1.resources({ resourceId: resource.id }).repository.delete());
    emit(context, { resource, accepted }, () => `Unlinked the repository of ${resource.slug}.\n`);
  },
};

export const resourceRepo: Command = {
  name: "resource repo",
  usage: "acorn resource repo <resource>",
  summary: "Show the GitHub repository linked to a resource",
  async run(context) {
    const [resourceRef] = positionalArguments(context.args.positionals, ["resource"]);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const { data, error } = await client.api.v1.resources({ resourceId: resource.id }).repository.get();
    if (error) {
      // The resource exists (resolved above), so a 404 means it has no link yet.
      const problem = problemOf(error);
      if (problem?.status !== 404 || problem.code === "RESOURCE_NOT_FOUND") throw error;
      emit(
        context,
        null,
        () =>
          `No repository linked to ${resource.slug}. Link one with \`acorn resource link ${resource.slug} <owner/repo>\`.\n`
      );
      return;
    }
    emit(context, data, () => describeLink(data));
  },
};
